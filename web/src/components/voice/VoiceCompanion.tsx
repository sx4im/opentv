import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Button } from 'open-design-ui/button';
import { voiceApi } from '../../api/voice-companion';
import { canTryStreaming, connectStreamingAsr, openVoiceCapture, useVoiceInput, type VoiceStatus } from './useVoiceInput';
import { useI18n } from '../../store/useI18n';
import { getHost, nativePermissions, type NativePermissionSnapshot } from '../../host';
import { buildWorkspacePath, homeTabToPath } from '../../router/paths';
import { canOpenExport, canvasKey, useAppStore } from '../../store/useAppStore';
import {
  captureFrameAndThumb,
  collectVisibleElementTable,
  computeThumbDiffScore,
  type FreefallCommand,
  type FreefallMode,
  type FreefallModelOption,
  type GuideAnnotation,
} from './freefallClient';
import { FreefallOverlay } from './FreefallOverlay';
import { collectOrbObstacles, computeOrbOffset, type OrbOffset } from './orbPlacement';
import {
  formatShortVisionLabel,
  observeOpenSkydiveVisibility,
  readOpenSkydivePrefs,
  subscribeOpenSkydivePrefs,
  writeOpenSkydivePrefs,
} from './openSkydivePrefs';
import { LazyStyle } from '../common/LazyStyle';
import voiceCss from '@/components/voice/voiceStyles';

interface VoiceAction {
  type:
    | 'agent.open'
    | 'agent.close'
    | 'agent.send'
    | 'agent.stop'
    | 'agent.stopAndSend'
    | 'canvas.zoomIn'
    | 'canvas.zoomOut'
    | 'canvas.fitView'
    | 'canvas.addNode'
    | 'canvas.focusNode'
    | 'canvas.updateNodePrompt'
    | 'canvas.runNode'
    | 'canvas.runWorkflow'
    | 'canvas.undo'
    | 'canvas.redo'
    | 'app.navigate'
    | 'app.openProject'
    | 'ui.clickText'
    | 'os.openApp'
    | 'os.openUrl';
  prompt?: string;
  autoRun?: boolean;
  nodeType?: 'text' | 'image' | 'video' | 'audio' | 'script';
  nodeId?: string;
  nodeIndex?: number;
  projectId?: string;
  projectIndex?: number;
  projectName?: string;
  text?: string;
  target?: 'home' | 'projects' | 'canvas' | 'remake' | 'settings' | 'export';
  appName?: string;
  url?: string;
  label?: string;
}

interface RecoverResponse {
  canAutoHeal: boolean;
  reply: string;
  actions: VoiceAction[];
  latencyMs: number;
}

interface TurnPlanResponse {
  turnComplete: boolean;
  consumed?: string;
  waiting?: boolean;
  eouProbability?: number;
  eouMs?: number;
  reason?: string;
  reply: string;
  actions: VoiceAction[];
  latencyMs: number;
  source: 'emergency-stop' | 'fast-rule' | 'livekit-eou' | 'local-mlx' | 'llm' | 'fallback';
}

type ControlMode = 'bridge' | 'dexter';

interface FeedItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  actions?: VoiceAction[];
  latencyMs?: number;
}

interface CursorVisual {
  visible: boolean;
  x: number;
  y: number;
  label: string;
  isOs: boolean;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

type CompanionPhase = 'idle' | 'listening' | 'waiting_eou' | 'acting';
type SttEngine = 'stream' | 'local' | 'browser';

const SAMPLE_RATE_TARGET = 16_000;
const VAD_RMS_THRESHOLD = 0.013;
const VAD_PEAK_MIN_RMS = 0.022;
const VAD_MIN_SPEECH_CHUNKS = 4; // ~170ms sustained voice required to ignore keyboard/mouse clicks.
const PRE_ROLL_CHUNKS = 8; // ~350ms pre-roll at 2048/48000s per chunk so first syllables are never clipped.
const SPECULATIVE_PAUSE_MS = 320; // Fire local MLX speculative pre-flight (final=false) at 320ms silence.
const STREAM_COMMIT_MS = 780; // Wait 780ms natural pause before committing full utterance (0ms extra wait if pre-flight hit).
const SHORT_PAUSE_MS = 280;
const FINAL_PAUSE_MS = 750;
const INCOMPLETE_PAUSE_MS = 1_800;
const INTERIM_INTERVAL_MS = 450;
const MAX_UTTERANCE_MS = 22_000;

// Poll until predicate succeeds or maxMs elapses (avoids fixed 650ms/180ms sleeps).
async function waitUntil(predicate: () => boolean, maxMs: number, stepMs = 25): Promise<void> {
  const deadline = performance.now() + maxMs;
  while (performance.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => window.setTimeout(r, stepMs));
  }
}

// Build chronological (oldest -> newest) turn history from newest-first feed,
// keeping clean alternating user/assistant pairs so LLMs never see a dangling older user turn.
function buildChronologicalHistory(items: FeedItem[], maxPairs = 2): Array<{ role: 'user' | 'assistant'; text: string }> {
  const pairs: Array<Array<{ role: 'user' | 'assistant'; text: string }>> = [];
  for (let i = 0; i < items.length - 1 && pairs.length < maxPairs; i++) {
    if (items[i].role === 'user' && items[i + 1].role === 'assistant') {
      pairs.push([
        { role: 'user', text: items[i].text },
        { role: 'assistant', text: items[i + 1].text },
      ]);
      i += 1;
    }
  }
  return pairs.reverse().flat();
}

function extractFinishedClauses(text: string): { finished: string[]; remainder: string } {
  const regex = /[^，,。！？!?；;]+[，,。！？!?；;]/g;
  const finished: string[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    finished.push(m[0]);
    lastIndex = regex.lastIndex;
  }
  return { finished, remainder: text.slice(lastIndex).trim() };
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

// Linear-interpolation resampling to 16 kHz mono Int16 PCM for cleaner Whisper input.
function resampleToInt16(chunks: Float32Array[], sourceRate: number): Int16Array {
  let totalLength = 0;
  for (const c of chunks) totalLength += c.length;
  if (totalLength === 0) return new Int16Array(0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const ratio = sourceRate / SAMPLE_RATE_TARGET;
  const outLength = Math.max(1, Math.floor(merged.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = merged[idx] ?? 0;
    const s1 = merged[Math.min(merged.length - 1, idx + 1)] ?? s0;
    const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

function encodeWav16k(pcm: Int16Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE_TARGET, true);
  view.setUint32(28, SAMPLE_RATE_TARGET * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  let off = 44;
  for (let i = 0; i < pcm.length; i++, off += 2) {
    view.setInt16(off, pcm[i], true);
  }
  return buffer;
}

const DEMO_CHIPS_ZH = [
  '让 Agent 写一个三镜赛博朋克短剧分镜',
  '停一下，中止 Agent',
  '新建一个视频节点',
  '放大画布',
  '打开飞书',
];

const DEMO_CHIPS_EN = [
  'Ask Agent to write a 3-shot cyberpunk storyboard',
  'Stop the running Agent',
  'Add a new video node',
  'Zoom in canvas',
  'Open Safari',
];

export function VoiceCompanion() {
  const location = useLocation();
  const navigate = useNavigate();
  const locale = useAppStore((s) => s.locale);
  const exportOpen = useAppStore(s => s.modal?.kind === 'export');
  const isZh = locale === 'zh-CN';
  const demoChips = isZh ? DEMO_CHIPS_ZH : DEMO_CHIPS_EN;

  const voiceCopy = useI18n().voiceCompanion;
  const browserSttAvailable = Boolean(getSpeechRecognitionCtor());
  const [open, setOpen] = useState(false);
  const [pillPos, setPillPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = window.localStorage.getItem('otv_openskydive_pos') || window.localStorage.getItem('otv_opendive_pos');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { x?: number; y?: number };
      if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
        return { x: parsed.x, y: parsed.y };
      }
    } catch {
      // Ignore invalid stored coordinates.
    }
    return null;
  });
  const [isDraggingPill, setIsDraggingPill] = useState(false);
  const hudRootRef = useRef<HTMLDivElement | null>(null);
  const dragMovedRef = useRef(false);
  const initialPrefs = useMemo(() => readOpenSkydivePrefs(), []);
  const [sttEngine, setSttEngine] = useState<SttEngine>(initialPrefs.sttEngine);
  const [controlMode, setControlMode] = useState<ControlMode>('bridge');
  const [freefallMode, setFreefallMode] = useState<FreefallMode>(initialPrefs.mode);
  const [visionModelSpec, setVisionModelSpec] = useState<string>(
    initialPrefs.visionModelSpec || 'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
  );
  const [customLocalUrl, setCustomLocalUrl] = useState<string>(initialPrefs.customLocalUrl);
  const [guideAnnotations, setGuideAnnotations] = useState<GuideAnnotation[]>([]);
  const [guideAnswer, setGuideAnswer] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    cmd: FreefallCommand;
    resolve: (allowed: boolean) => void;
  } | null>(null);
  const [dryRunPreview, setDryRunPreview] = useState<{
    transcript: string;
    commands: FreefallCommand[];
    elementMap: Map<number, HTMLElement>;
  } | null>(null);
  const [screenReady, setScreenReady] = useState(false);
  const { micNotice, setMicNotice, checkVoiceInput, cancelStart } = useVoiceInput(sttEngine, locale);
  const [micOn, setMicOn] = useState(false);
  const [ttsOn, setTtsOn] = useState(initialPrefs.ttsOn);
  const [pillCollapsed, setPillCollapsed] = useState(initialPrefs.collapsed);
  const [pillHidden, setPillHidden] = useState(initialPrefs.hidden);
  const [phase, setPhase] = useState<CompanionPhase>('idle');
  const [liveTranscript, setLiveTranscript] = useState('');
  const [eouStatus, setEouStatus] = useState('');
  const [textInput, setTextInput] = useState('');
  const [levels, setLevels] = useState<number[]>([4, 6, 8, 5, 7, 5, 4]);
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [backendStatus, setBackendStatus] = useState<VoiceStatus | null>(null);
  const [cursor, setCursor] = useState<CursorVisual>({
    visible: false,
    x: 420,
    y: 260,
    label: '',
    isOs: false,
  });

  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const micDesiredRef = useRef(false);
  const chunksRef = useRef<Float32Array[]>([]);
  const preRollRef = useRef<Float32Array[]>([]);
  const speechActiveRef = useRef(false);
  const voiceChunkStreakRef = useRef(0);
  const peakRmsRef = useRef(0);
  const speechStartAtRef = useRef(0);
  const lastVoiceAtRef = useRef(0);
  const lastInterimAtRef = useRef(0);
  const shortPauseCheckedRef = useRef(false);
  const busyRef = useRef(false);
  const speakingTtsRef = useRef(false);
  const cursorTimerRef = useRef<number | null>(null);
  const browserTurnTimerRef = useRef<number | null>(null);
  const browserFinalTimerRef = useRef<number | null>(null);
  const browserAccumRef = useRef('');
  const turnAbortRef = useRef<AbortController | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const streamTextRef = useRef('');
  const consumedLengthRef = useRef(0);
  const incInFlightRef = useRef(false);
  const lastIncSentLenRef = useRef(0);
  const lastIncAtRef = useRef(0);
  const specTimerRef = useRef<number | null>(null);
  const commitTimerRef = useRef<number | null>(null);
  const specAbortRef = useRef<AbortController | null>(null);
  const specPlanRef = useRef<{ transcript: string; plan: TurnPlanResponse } | null>(null);
  const specPromiseRef = useRef<{ transcript: string; promise: Promise<TurnPlanResponse | null> } | null>(null);
  const lastEscAtRef = useRef<number | null>(null);
  const controlModeRef = useRef<ControlMode>('bridge');
  controlModeRef.current = controlMode;
  const freefallModeRef = useRef<FreefallMode>('drive');
  freefallModeRef.current = freefallMode;
  const visionModelSpecRef = useRef<string>(visionModelSpec);
  visionModelSpecRef.current = visionModelSpec;
  const customLocalUrlRef = useRef<string>(customLocalUrl);
  customLocalUrlRef.current = customLocalUrl;
  const isDrivingRef = useRef(false);
  const yieldedRef = useRef(false);
  const freefallAbortRef = useRef<AbortController | null>(null);
  const guideClearTimerRef = useRef<number | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const screenVideoRef = useRef<HTMLVideoElement | null>(null);
  const lastClickedElRef = useRef<HTMLElement | null>(null);
  const incompleteClauseRef = useRef(false);
  const executedClauseCountRef = useRef(0);
  const feedRef = useRef<FeedItem[]>([]);
  feedRef.current = feed;
  // Closed-loop post-action watcher state: observes toasts, workflowErrors, node status, and jobs.
  const watchRef = useRef<{
    active: boolean;
    goal: string;
    startedAt: number;
    seenToastIds: Set<string>;
    seenWorkflowErrors: unknown;
    targetNodeId: string | null;
    healedOnce: boolean;
    sawRunning: boolean;
    recovering: boolean;
    watchingAgent: boolean;
  }>({
    active: false,
    goal: '',
    startedAt: 0,
    seenToastIds: new Set(),
    seenWorkflowErrors: undefined,
    targetNodeId: null,
    healedOnce: false,
    sawRunning: false,
    recovering: false,
    watchingAgent: false,
  });
  const executeActionsRef = useRef<(actions: VoiceAction[], goal?: string, isRecovery?: boolean) => Promise<void>>(
    async () => undefined,
  );

  // Stay bidirectionally synced with SettingsCenter -> OpenSkydive.
  useEffect(() => {
    return subscribeOpenSkydivePrefs((next) => {
      if (next.visionModelSpec) setVisionModelSpec(next.visionModelSpec);
      if (next.customLocalUrl) setCustomLocalUrl(next.customLocalUrl);
      setFreefallMode(next.mode);
      setSttEngine(next.sttEngine);
      setTtsOn(next.ttsOn);
      setPillCollapsed(next.collapsed);
      setPillHidden(next.hidden);
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    return observeOpenSkydiveVisibility((signal) => {
      const poll = () => {
        if (document.hidden || signal.aborted) return;
        voiceApi.getVoiceCompanionStatus(locale, signal)
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (signal.aborted || !data) return;
            setBackendStatus(data);
            // Auto-adopt the best available vision model if the stored spec is unavailable or legacy.
            if (Array.isArray(data.visionModels) && typeof data.defaultVisionModel === 'string' && data.defaultVisionModel) {
              const cur = visionModelSpecRef.current;
              const curValid = (data.visionModels as FreefallModelOption[]).some(
                (m) => m.spec === cur && m.available,
              );
              if (!cur || !curValid) {
                setVisionModelSpec(data.defaultVisionModel);
                writeOpenSkydivePrefs({ visionModelSpec: data.defaultVisionModel });
              }
            }
          })
          .catch(() => undefined);
      };
      poll();
      const timer = window.setInterval(poll, 12_000);
      signal.addEventListener('abort', () => window.clearInterval(timer));
    });
  }, [open, locale]);

  const flyCursorTo = useCallback((selector: string | null, label: string, isOs = false) => {
    let x = window.innerWidth * 0.5;
    let y = isOs ? 32 : window.innerHeight * 0.45;
    if (!isOs && selector) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          x = Math.min(window.innerWidth - 220, Math.max(24, rect.left + rect.width * 0.5));
          y = Math.min(window.innerHeight - 60, Math.max(24, rect.top + rect.height * 0.4));
        }
      }
    }
    setCursor({ visible: true, x, y, label, isOs });
    if (cursorTimerRef.current) window.clearTimeout(cursorTimerRef.current);
    cursorTimerRef.current = window.setTimeout(() => {
      setCursor((prev) => ({ ...prev, visible: false }));
    }, 2600);
  }, []);

  const speakShort = useCallback(
    (text: string) => {
      if (!ttsOn || !text || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = isZh ? 'zh-CN' : 'en-US';
        utter.rate = 1.15;
        speakingTtsRef.current = true;
        utter.onend = () => {
          window.setTimeout(() => {
            speakingTtsRef.current = false;
          }, 250);
        };
        utter.onerror = () => {
          speakingTtsRef.current = false;
        };
        window.speechSynthesis.speak(utter);
      } catch {
        speakingTtsRef.current = false;
      }
    },
    [ttsOn],
  );

  const ensureWorkspaceCanvas = useCallback(async (): Promise<{ projectId: string; canvasId: string } | null> => {
    const state = useAppStore.getState();
    if (state.activeProjectId && state.activeCanvasId) {
      if (!location.pathname.startsWith('/projects/')) {
        void navigate(buildWorkspacePath(state.activeProjectId, 'canvas', state.activeCanvasId));
      }
      return { projectId: state.activeProjectId, canvasId: state.activeCanvasId };
    }
    if (state.projects.length > 0) {
      const first = state.projects[0];
      const opened = await state.openProject(first.id, first.activeCanvasId).catch(() => null);
      const cid = opened?.canvasId || first.activeCanvasId;
      void navigate(buildWorkspacePath(first.id, 'canvas', cid));
      return { projectId: first.id, canvasId: cid };
    }
    const created = await state
      .createProject({ name: '语音短剧演示', kind: 'short-drama', aspectRatio: '9:16' })
      .catch(() => null);
    if (!created) return null;
    void navigate(buildWorkspacePath(created.id, 'canvas', created.activeCanvasId));
    return { projectId: created.id, canvasId: created.activeCanvasId };
  }, [location.pathname, navigate]);

  const armWatcher = useCallback(
    (goal: string, opts?: { targetNodeId?: string | null; watchingAgent?: boolean; preserveHealCap?: boolean }) => {
      const s = useAppStore.getState();
      const prev = watchRef.current;
      watchRef.current = {
        active: true,
        goal: goal || prev.goal,
        startedAt: Date.now(),
        seenToastIds: new Set(s.toasts.map((t) => t.id)),
        seenWorkflowErrors: s.workflowErrors,
        targetNodeId: opts?.targetNodeId ?? s.selectedNodeId ?? s.selectedNodeIds[0] ?? null,
        healedOnce: opts?.preserveHealCap ? prev.healedOnce : false,
        sawRunning: false,
        recovering: false,
        watchingAgent: Boolean(opts?.watchingAgent),
      };
      setEouStatus('👀 盯盘中 · 正在观察执行结果与界面状态...');
    },
    [],
  );

  const executeActions = useCallback(
    async (actions: VoiceAction[], goal = '', isRecovery = false) => {
      const shouldWatch = actions.some((a) =>
        a.type === 'canvas.runNode' ||
        a.type === 'canvas.updateNodePrompt' ||
        a.type === 'canvas.runWorkflow' ||
        a.type === 'ui.clickText' ||
        a.type === 'agent.send' ||
        a.type === 'agent.stopAndSend',
      );
      const isAgentAction = actions.some((a) => a.type === 'agent.send' || a.type === 'agent.stopAndSend');
      if (shouldWatch) {
        armWatcher(goal, {
          watchingAgent: isAgentAction,
          preserveHealCap: isRecovery,
        });
      }

      for (const action of actions) {
        const state = useAppStore.getState();
        const resolveActiveSessionId = (s: ReturnType<typeof useAppStore.getState>, pid: string, cid?: string | null) =>
          (cid ? s.activeSessionId[canvasKey(pid, cid)] : undefined) || s.activeSessionId[pid];

        switch (action.type) {
          case 'agent.open': {
            await ensureWorkspaceCanvas();
            useAppStore.getState().setAgentDock('sidebar');
            flyCursorTo('[data-testid="agent-panel"]', action.label || '展开 Agent');
            break;
          }
          case 'agent.close': {
            state.setAgentDock('closed');
            flyCursorTo('[data-testid="agent-panel"]', action.label || '收起 Agent');
            break;
          }
          case 'agent.stop': {
            const pid = state.activeProjectId;
            const sid = pid ? resolveActiveSessionId(state, pid, state.activeCanvasId) : undefined;
            flyCursorTo('[data-testid="agent-composer-send-btn"]', action.label || '中止 Agent');
            if (pid && sid) {
              await state.stopAgentSession(pid, sid).catch(() => undefined);
              state.pushToast('OpenSkydive：已中止当前 Agent 执行', 'info');
            }
            break;
          }
          case 'agent.send':
          case 'agent.stopAndSend': {
            const target = await ensureWorkspaceCanvas();
            if (!target || !action.prompt?.trim()) break;
            const cur = useAppStore.getState();
            cur.setAgentDock('sidebar');
            await waitUntil(() => Boolean(document.querySelector('[data-testid="agent-composer-send-btn"]')), 200);
            const sid = resolveActiveSessionId(cur, target.projectId, target.canvasId);
            if (action.type === 'agent.stopAndSend' && sid) {
              flyCursorTo('[data-testid="agent-composer-send-btn"]', '打断并重发给 Agent');
              await cur.stopAgentSession(target.projectId, sid).catch(() => undefined);
            } else {
              flyCursorTo('[data-testid="agent-composer-send-btn"]', action.label || '发送指令给 Agent');
            }
            const nextState = useAppStore.getState();
            const activeSid = resolveActiveSessionId(nextState, target.projectId, target.canvasId);
            // Omit modelId/agentId so agentSend.ts resolves the workspace's guaranteed-available default model.
            const ok = await nextState.sendAgentMessage(target.projectId, activeSid, {
              canvasId: target.canvasId,
              content: action.prompt.trim(),
              ...(nextState.selectedNodeIds.length > 0 ? { selectedNodeIds: nextState.selectedNodeIds } : {}),
            });
            if (!ok) {
              nextState.pushToast('Agent 发送未生效（请先在右侧 Agent 面板确认模型已就绪）', 'warning');
            }
            break;
          }
          case 'canvas.zoomIn':
          case 'canvas.zoomOut':
          case 'canvas.fitView': {
            await ensureWorkspaceCanvas();
            const op = action.type.slice('canvas.'.length);
            flyCursorTo('.react-flow__pane', action.label || op);
            window.dispatchEvent(new CustomEvent('opentv:voice-canvas', { detail: { op } }));
            break;
          }
          case 'canvas.addNode': {
            await ensureWorkspaceCanvas();
            const nodeType = action.nodeType || 'video';
            const created = useAppStore.getState().addNode(nodeType, {
              ...(action.prompt ? { data: { prompt: action.prompt } } : {}),
            });
            if (created?.id) {
              useAppStore.getState().requestFocusNode(created.id);
            }
            flyCursorTo('.react-flow__pane', action.label || `新建 ${nodeType} 节点`);
            break;
          }
          case 'canvas.focusNode': {
            const canvas = state.getActiveCanvas();
            // Sort nodes spatially from top-left (smallest x + y) so nodeIndex=0 always lands on the top-left node.
            const sortedNodes = [...(canvas?.nodes || [])].sort(
              (a, b) => a.position.x + a.position.y - (b.position.x + b.position.y),
            );
            const wantsImage = /图|图片|角色|人物/.test(action.label || goal);
            const preferredList =
              wantsImage && sortedNodes.some((n) => n.type === 'image')
                ? sortedNodes.filter((n) => n.type === 'image')
                : sortedNodes;
            const targetNode =
              (action.nodeId && canvas?.nodes.find((n) => n.id === action.nodeId)) ||
              (typeof action.nodeIndex === 'number' && preferredList[action.nodeIndex]) ||
              preferredList[0] ||
              sortedNodes[0];
            if (targetNode) {
              state.selectNode(targetNode.id);
              state.requestFocusNode(targetNode.id);
              flyCursorTo(
                `.react-flow__node[data-id="${targetNode.id}"]`,
                action.label || `聚焦 ${targetNode.data.label || targetNode.type}`,
              );
            }
            break;
          }
          case 'canvas.updateNodePrompt': {
            await ensureWorkspaceCanvas();
            const cur = useAppStore.getState();
            const canvas = cur.getActiveCanvas();
            const targetNode =
              (action.nodeId && canvas?.nodes.find((n) => n.id === action.nodeId)) ||
              (cur.selectedNodeId && canvas?.nodes.find((n) => n.id === cur.selectedNodeId)) ||
              (cur.selectedNodeIds[0] && canvas?.nodes.find((n) => n.id === cur.selectedNodeIds[0])) ||
              canvas?.nodes[0];
            if (!targetNode || !action.prompt?.trim()) break;
            watchRef.current.targetNodeId = targetNode.id;
            cur.selectNode(targetNode.id);
            cur.updateNode(targetNode.id, { prompt: action.prompt.trim() }, true, true);
            flyCursorTo(
              `.react-flow__node[data-id="${targetNode.id}"]`,
              action.label || (action.autoRun ? '填提示词并生成' : '更新提示词'),
            );
            if (action.autoRun) {
              await new Promise((r) => window.setTimeout(r, 120));
              await useAppStore.getState().runNode(targetNode.id).catch(() => undefined);
            }
            break;
          }
          case 'canvas.runNode': {
            await ensureWorkspaceCanvas();
            const cur = useAppStore.getState();
            const canvas = cur.getActiveCanvas();
            const targetNode =
              (action.nodeId && canvas?.nodes.find((n) => n.id === action.nodeId)) ||
              (cur.selectedNodeId && canvas?.nodes.find((n) => n.id === cur.selectedNodeId)) ||
              (cur.selectedNodeIds[0] && canvas?.nodes.find((n) => n.id === cur.selectedNodeIds[0])) ||
              canvas?.nodes[0];
            if (!targetNode) break;
            watchRef.current.targetNodeId = targetNode.id;
            cur.selectNode(targetNode.id);
            flyCursorTo(`.react-flow__node[data-id="${targetNode.id}"]`, action.label || '运行当前节点');
            await cur.runNode(targetNode.id).catch(() => undefined);
            break;
          }
          case 'canvas.runWorkflow': {
            await ensureWorkspaceCanvas();
            const cur = useAppStore.getState();
            const ids = (cur.getActiveCanvas()?.nodes || []).map((n) => n.id);
            flyCursorTo('.otv-canvas-bottom-bar', action.label || '运行工作流');
            if (ids.length > 0) {
              await cur.runWorkflow({ nodeIds: ids }).catch(() => undefined);
            }
            break;
          }
          case 'canvas.undo': {
            state.undo();
            flyCursorTo('.react-flow__pane', '撤销');
            break;
          }
          case 'canvas.redo': {
            state.redo();
            flyCursorTo('.react-flow__pane', '重做');
            break;
          }
          case 'app.navigate': {
            if (action.target === 'settings') {
              state.openSettings('providers');
              flyCursorTo('[data-testid="settings-modal"]', '打开设置');
            } else if (action.target === 'export') {
              if (!canOpenExport(state)) {
                state.pushToast(state.locale === 'zh-CN' ? '请先在画布中添加节点' : 'Add a node to the canvas first', 'warning');
                break;
              }
              state.openModal('export');
              flyCursorTo('.otv-modal', '打开导出');
            } else if (action.target === 'canvas') {
              await ensureWorkspaceCanvas();
              flyCursorTo('.react-flow__pane', '进入画布');
            } else if (action.target === 'home' || action.target === 'projects' || action.target === 'remake') {
              void navigate(homeTabToPath(action.target));
              flyCursorTo(null, `切换至 ${action.target}`);
            }
            break;
          }
          case 'app.openProject': {
            let projects = useAppStore.getState().projects;
            if (projects.length === 0) {
              await useAppStore.getState().refreshProjects().catch(() => undefined);
              projects = useAppStore.getState().projects;
            }
            const query = (action.projectName || '').trim().toLowerCase();
            const targetProject =
              (action.projectId && projects.find((p) => p.id === action.projectId)) ||
              (query
                ? projects.find((p) => p.name.toLowerCase().includes(query))
                : undefined) ||
              (typeof action.projectIndex === 'number' ? projects[action.projectIndex] : undefined) ||
              projects[0];
            if (!targetProject) {
              useAppStore.getState().pushToast('未找到可打开的项目', 'warning');
              break;
            }
            // Glide cursor onto the matching project card if currently visible on screen.
            const cardEl = Array.from(document.querySelectorAll<HTMLElement>('button, article, [role="button"], .otv-project-card'))
              .find((el) => !el.closest('[data-testid="voice-companion-hud"]') && el.innerText.includes(targetProject.name.slice(0, 8)));
            if (cardEl) {
              const r = cardEl.getBoundingClientRect();
              setCursor({
                visible: true,
                x: Math.min(window.innerWidth - 220, Math.max(24, r.left + r.width * 0.5)),
                y: Math.min(window.innerHeight - 60, Math.max(24, r.top + r.height * 0.4)),
                label: action.label || `打开「${targetProject.name.slice(0, 14)}」`,
                isOs: false,
              });
            } else {
              flyCursorTo(null, action.label || `打开「${targetProject.name.slice(0, 14)}」`);
            }
            const opened = await useAppStore
              .getState()
              .openProject(targetProject.id, targetProject.activeCanvasId)
              .catch(() => null);
            const canvasId = opened?.canvasId || targetProject.activeCanvasId;
            void navigate(buildWorkspacePath(targetProject.id, 'canvas', canvasId));
            // Resolve as soon as the canvas pane mounts instead of sleeping a fixed 650ms.
            await waitUntil(() => Boolean(document.querySelector('.react-flow__pane')), 650);
            break;
          }
          case 'ui.clickText': {
            const needle = (action.text || '').trim().toLowerCase();
            if (!needle) break;
            const candidates = Array.from(
              document.querySelectorAll<HTMLElement>('button, a, [role="button"], [role="tab"], [role="menuitem"]'),
            ).filter((el) => {
              if (el.closest('[data-testid="voice-companion-hud"]')) return false;
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            });
            const match =
              candidates.find((el) => el.innerText.trim().toLowerCase() === needle) ||
              candidates.find((el) => el.innerText.trim().toLowerCase().includes(needle));
            if (match) {
              const r = match.getBoundingClientRect();
              setCursor({
                visible: true,
                x: Math.min(window.innerWidth - 220, Math.max(24, r.left + r.width * 0.5)),
                y: Math.min(window.innerHeight - 60, Math.max(24, r.top + r.height * 0.5)),
                label: action.label || `点击「${action.text}」`,
                isOs: false,
              });
              match.click();
            } else {
              useAppStore.getState().pushToast(`当前界面未找到元素：${action.text}`, 'warning');
            }
            break;
          }
          case 'os.openApp':
          case 'os.openUrl': {
            flyCursorTo(null, `破壁控电脑 → ${action.label || action.appName || action.url}`, true);
            const res = await fetch('/api/voice-companion/system-action', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(action),
            });
            const data = (await res.json().catch(() => ({ ok: false, summary: '系统执行失败' }))) as {
              ok: boolean;
              summary: string;
            };
            useAppStore.getState().pushToast(data.summary, data.ok ? 'success' : 'warning');
            break;
          }
        }
      }
    },
    [armWatcher, ensureWorkspaceCanvas, flyCursorTo, navigate],
  );
  executeActionsRef.current = executeActions;

  const collectUiContext = useCallback(() => {
    const s = useAppStore.getState();
    const pid = s.activeProjectId;
    const cid = s.activeCanvasId;
    const sid = pid ? (cid ? s.activeSessionId[canvasKey(pid, cid)] : undefined) || s.activeSessionId[pid] : undefined;
    const session = pid && sid ? (s.sessions[pid] || []).find((it) => it.id === sid) : undefined;
    const canvas = s.getActiveCanvas();
    const selectedId = s.selectedNodeId || s.selectedNodeIds[0] || null;
    const selNode = selectedId ? canvas?.nodes.find((n) => n.id === selectedId) : undefined;
    const visibleButtons = Array.from(
      document.querySelectorAll<HTMLElement>('button, a, [role="button"], [role="tab"]'),
    )
      .filter((el) => {
        if (el.closest('[data-testid="voice-companion-hud"]')) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
      .filter((txt) => txt.length > 0 && txt.length <= 28)
      .filter((txt, idx, arr) => arr.indexOf(txt) === idx)
      .slice(0, 24);
    return {
      pathname: location.pathname,
      activeProjectId: pid,
      activeCanvasId: cid,
      agentDock: s.agentDock,
      agentRunning: session?.state === 'running',
      activeJobCount: s.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length,
      selectedNode: selNode
        ? {
            id: selNode.id,
            type: selNode.type,
            label: selNode.data.label,
            prompt: (selNode.data.prompt || '').slice(0, 200),
            hasPrompt: Boolean(selNode.data.prompt?.trim()),
            hasOutput: Boolean(
              (selNode.data.outputAssets && selNode.data.outputAssets.length > 0) || selNode.data.outputText,
            ),
            status: selNode.data.status,
            error: selNode.data.errorMessage || undefined,
          }
        : null,
      projects: s.projects.slice(0, 12).map((p, index) => ({
        index,
        id: p.id,
        name: p.name,
      })),
      nodeCount: canvas?.nodes.length ?? 0,
      nodeSummaries: [...(canvas?.nodes || [])]
        .sort((a, b) => a.position.x + a.position.y - (b.position.x + b.position.y))
        .slice(0, 8)
        .map((n, idx) => ({
          index: idx,
          id: n.id,
          type: n.type,
          label: n.data.label,
          hasPrompt: Boolean(n.data.prompt?.trim()),
          status: n.data.status,
        })),
      visibleButtons,
    };
  }, [location.pathname]);

  // Closed-loop post-action watcher: monitors toasts, workflowErrors, node status, jobs, and Agent state.
  useEffect(() => {
    const triggerRecovery = async (errorMessage: string) => {
      const watch = watchRef.current;
      if (!watch.active || watch.recovering || watch.healedOnce) return;
      watch.recovering = true;
      watch.healedOnce = true;

      const noticeId = `${Date.now()}-watch-err`;
      setFeed((prev) => [
        { id: noticeId, role: 'assistant', text: `👀 盯盘捕获报错：${errorMessage}` },
        ...prev.slice(0, 14),
      ]);
      setEouStatus('🛠️ 捕获报错 · 正在自动诊断并尝试自愈...');

      try {
        const res = await fetch('/api/voice-companion/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            goal: watch.goal,
            errorMessage,
            context: collectUiContext(),
          }),
        });
        const data = (await res.json()) as RecoverResponse;
        setFeed((prev) => [
          {
            id: `${Date.now()}-watch-heal`,
            role: 'assistant',
            text: data.reply || '已尝试自愈。',
            actions: data.actions,
            latencyMs: data.latencyMs,
          },
          ...prev.slice(0, 14),
        ]);
        if (data.reply) speakShort(data.reply);

        if (Array.isArray(data.actions) && data.actions.length > 0) {
          watch.recovering = false;
          await executeActionsRef.current(data.actions, watch.goal, true);
        } else {
          watch.active = false;
          watch.recovering = false;
          setEouStatus('⚠️ 已提示错误原因 · 等待你的进一步指令');
        }
      } catch {
        watch.active = false;
        watch.recovering = false;
        setEouStatus('⚠️ 自愈诊断失败 · 请查看页面提示');
      }
    };

    const unsubscribe = useAppStore.subscribe((state) => {
      const watch = watchRef.current;
      if (!watch.active) return;
      if (Date.now() - watch.startedAt > 30_000) {
        watch.active = false;
        return;
      }

      // 1. Watch new error/warning toasts (e.g. missing prompt validation or API failure).
      for (const toast of state.toasts) {
        if (watch.seenToastIds.has(toast.id)) continue;
        watch.seenToastIds.add(toast.id);
        if (toast.kind === 'error' || toast.kind === 'warning') {
          void triggerRecovery(toast.message);
          return;
        }
      }

      // 2. Watch workflow validation errors.
      if (
        state.workflowErrors &&
        state.workflowErrors !== watch.seenWorkflowErrors &&
        state.workflowErrors.issues.length > 0
      ) {
        watch.seenWorkflowErrors = state.workflowErrors;
        const msg = state.workflowErrors.issues.map((i) => i.message).join('；');
        void triggerRecovery(msg);
        return;
      }

      // 3. Watch provider-setup modal triggered when credentials are missing.
      if (state.modal?.kind === 'provider-setup') {
        void triggerRecovery('当前节点所选模型尚未配置 API Key 或登录凭证');
        return;
      }

      // 4. Watch target node status & job lifecycle (running -> completed / error).
      const canvas = state.getActiveCanvas();
      const targetNode = watch.targetNodeId ? canvas?.nodes.find((n) => n.id === watch.targetNodeId) : undefined;
      if (targetNode?.data.status === 'error') {
        void triggerRecovery(targetNode.data.errorMessage || '节点生成失败');
        return;
      }

      const activeJobs = state.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
      const pid = state.activeProjectId;
      const cid = state.activeCanvasId;
      const sid = pid ? (cid ? state.activeSessionId[canvasKey(pid, cid)] : undefined) || state.activeSessionId[pid] : undefined;
      const session = pid && sid ? (state.sessions[pid] || []).find((it) => it.id === sid) : undefined;

      if (watch.watchingAgent && session?.state === 'failed' && session.error) {
        void triggerRecovery(session.error);
        return;
      }

      const isCurrentlyRunning =
        targetNode?.data.status === 'running' ||
        targetNode?.data.status === 'queued' ||
        activeJobs.length > 0 ||
        (watch.watchingAgent && session?.state === 'running');

      if (isCurrentlyRunning && !watch.sawRunning) {
        watch.sawRunning = true;
        setEouStatus(
          watch.watchingAgent
            ? '👀 盯盘中：右侧 Agent 正在处理，等待完成...'
            : '👀 盯盘中：节点正在生成，等待出图...',
        );
      } else if (watch.sawRunning && !isCurrentlyRunning) {
        watch.active = false;
        const doneMsg = watch.watchingAgent
          ? '✅ 盯盘确认：Agent 已完成本轮处理。'
          : '✅ 盯盘确认：生成完成，画布已更新。';
        setFeed((prev) => [{ id: `${Date.now()}-watch-ok`, role: 'assistant', text: doneMsg }, ...prev.slice(0, 14)]);
        setEouStatus('✅ 执行已完成 · 继续聆听');
        speakShort(watch.watchingAgent ? 'Agent 已处理完成。' : '生成完成，画布已更新。');
      }
    });

    return unsubscribe;
  }, [collectUiContext, speakShort]);

  const commitResolvedPlan = useCallback(
    (cleaned: string, plan: TurnPlanResponse, speculativeHit = false, keepTranscript = false) => {
      incompleteClauseRef.current = false;
      const nowId = String(Date.now());
      // Prepend newest turn pair at the top so the latest command and result are always visible first.
      setFeed((prev) => [
        { id: `${nowId}-u`, role: 'user', text: cleaned },
        {
          id: `${nowId}-a`,
          role: 'assistant',
          text: plan.reply || (plan.actions.length ? '已执行。' : '收到。'),
          actions: plan.actions,
          latencyMs: speculativeHit ? 0 : plan.latencyMs,
        },
        ...prev.slice(0, 12),
      ]);
      // Execute UI / Agent / OS actions asynchronously so the mic stays open for the next sentence.
      if (plan.actions.length > 0) {
        void executeActions(plan.actions, cleaned);
      }
      if (plan.reply) speakShort(plan.reply);
      if (!keepTranscript) {
        setLiveTranscript('');
      }
      setEouStatus(
        keepTranscript
          ? `⚡ 边说边拆执行 (${plan.latencyMs}ms) · 继续听后半句...`
          : speculativeHit
            ? `⚡ 预推演 0ms 瞬发 (本地 MLX ${plan.latencyMs}ms) · 继续聆听`
            : plan.source === 'emergency-stop' || plan.source === 'fast-rule'
              ? `⚡ 零延迟直达 (${plan.latencyMs}ms) · 继续聆听`
              : plan.source === 'local-mlx'
                ? `🚀 本地 MLX 路由 (${plan.latencyMs}ms) · 继续聆听`
                : `✓ 云端语义执行 (${plan.latencyMs}ms) · 继续聆听`,
      );
      setPhase(micDesiredRef.current ? 'listening' : 'idle');
    },
    [executeActions, speakShort],
  );

  // Capture live 1280x720 tab viewport via one-click Chrome tab share (no macOS TCC prompt required).
  const ensureScreenCapture = useCallback(async (): Promise<boolean> => {
    const existing = screenStreamRef.current;
    if (existing && existing.getVideoTracks().some((t) => t.readyState === 'live') && screenVideoRef.current) {
      return true;
    }
    try {
      const displayOpts = {
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 5 } },
        audio: false,
        preferCurrentTab: true,
      } as DisplayMediaStreamOptions;
      const stream = await navigator.mediaDevices.getDisplayMedia(displayOpts);
      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      await waitUntil(() => video.videoWidth > 0 && video.videoHeight > 0, 1500, 30);
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        screenStreamRef.current = null;
        screenVideoRef.current = null;
        setScreenReady(false);
        setControlMode('bridge');
        setEouStatus('画面共享已结束，已切回「内部直控」');
      });
      screenStreamRef.current = stream;
      screenVideoRef.current = video;
      setScreenReady(true);
      return true;
    } catch {
      setScreenReady(false);
      setControlMode('bridge');
      setEouStatus('未授权当前标签页画面共享，已保持「内部直控」');
      return false;
    }
  }, []);

  const captureViewportJpeg = useCallback((): string | null => {
    const video = screenVideoRef.current;
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return null;
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, 1280, 720);
    return canvas.toDataURL('image/jpeg', 0.82);
  }, []);

  // Helper: write text cleanly into either a rich contenteditable editor (e.g. PromptMentionEditor) or native input/textarea.
  const writeTextToElement = useCallback((el: HTMLElement | null, text: string) => {
    const active = document.activeElement as HTMLElement | null;
    const editableEl =
      (el?.isContentEditable
        ? el
        : el?.closest<HTMLElement>('[contenteditable="true"]') ??
          el?.querySelector<HTMLElement>('[contenteditable="true"]') ??
          (active?.isContentEditable ? active : active?.closest<HTMLElement>('[contenteditable="true"]'))) || null;

    const nativeInput =
      !editableEl
        ? (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
            ? el
            : el?.closest<HTMLTextAreaElement | HTMLInputElement>('textarea, input') ??
              el?.querySelector<HTMLTextAreaElement | HTMLInputElement>('textarea, input') ??
              (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ? active : null))
        : null;

    if (editableEl) {
      editableEl.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editableEl);
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('insertText', false, text);
      editableEl.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    if (nativeInput) {
      nativeInput.focus();
      const proto =
        nativeInput instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(nativeInput, text);
      else nativeInput.value = text;
      nativeInput.dispatchEvent(new Event('input', { bubbles: true }));
      nativeInput.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    return false;
  }, []);

  // Helper: dispatch realistic click events at an element or viewport coordinate.
  const dispatchSyntheticClick = useCallback((el: HTMLElement, vx: number, vy: number, isDouble = false) => {
    lastClickedElRef.current = el;
    const eventInit: MouseEventInit = { bubbles: true, cancelable: true, clientX: vx, clientY: vy, view: window };
    el.dispatchEvent(new PointerEvent('pointerdown', { ...eventInit, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mousedown', eventInit));
    el.focus?.();
    el.dispatchEvent(new PointerEvent('pointerup', { ...eventInit, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new MouseEvent('mouseup', eventInit));
    el.click();
    if (isDouble) {
      el.dispatchEvent(new MouseEvent('dblclick', { ...eventInit, detail: 2 }));
    }
  }, []);

  // Helper: resolve a Freefall command's target viewport rect for Guide/Dry-run visual annotations.
  const resolveCommandAnnotation = useCallback(
    (cmd: FreefallCommand, elementMap: Map<number, HTMLElement>, idx: number): GuideAnnotation | null => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (cmd.elementId != null) {
        const el = elementMap.get(cmd.elementId);
        if (el && el.isConnected) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            if (cmd.verb === 'guide_point') {
              return {
                id: `ga-${Date.now()}-${idx}`,
                kind: 'point',
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                label: cmd.label || `#${cmd.elementId}`,
              };
            }
            if (cmd.verb === 'guide_step') {
              return {
                id: `ga-${Date.now()}-${idx}`,
                kind: 'step',
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                stepNum: cmd.stepNum ?? idx + 1,
                label: cmd.label,
              };
            }
            return {
              id: `ga-${Date.now()}-${idx}`,
              kind: 'box',
              x: Math.round(r.left),
              y: Math.round(r.top),
              w: Math.round(r.width),
              h: Math.round(r.height),
              label: cmd.label || cmd.targetDesc || cmd.raw,
            };
          }
        }
      }
      if (cmd.verb === 'guide_box' && cmd.x != null && cmd.y != null && cmd.w != null && cmd.h != null) {
        return {
          id: `ga-${Date.now()}-${idx}`,
          kind: 'box',
          x: Math.round((cmd.x / 1000) * vw),
          y: Math.round((cmd.y / 1000) * vh),
          w: Math.round((cmd.w / 1000) * vw),
          h: Math.round((cmd.h / 1000) * vh),
          label: cmd.label,
        };
      }
      if (cmd.x != null && cmd.y != null) {
        return {
          id: `ga-${Date.now()}-${idx}`,
          kind: cmd.verb === 'guide_step' ? 'step' : 'point',
          x: Math.round((cmd.x / 1000) * vw),
          y: Math.round((cmd.y / 1000) * vh),
          stepNum: cmd.stepNum,
          label: cmd.label || cmd.target || cmd.raw,
        };
      }
      return null;
    },
    [],
  );

  // Freefall Safety Gate prompt: pauses execution and awaits explicit Allow / Deny from user.
  const requestSafetyConfirmation = useCallback((cmd: FreefallCommand): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      setPendingConfirm({ cmd, resolve });
    });
  }, []);

  // Execute a single parsed Freefall command in Drive mode (or Guide overlay rendering).
  const runSingleFreefallCommand = useCallback(
    async (
      cmd: FreefallCommand,
      elementMap: Map<number, HTMLElement>,
      executedLog: string[],
      cursorState: { lastCx: number; lastCy: number },
      hudEl: HTMLElement | null,
    ): Promise<void> => {
      if (yieldedRef.current) return;

      // Safety Gate check before any flagged destructive/irreversible command.
      if (cmd.risk === 'confirm') {
        setEouStatus(`⚠️ 安全闸门拦截：${cmd.riskReason || cmd.raw}`);
        const allowed = await requestSafetyConfirmation(cmd);
        setPendingConfirm(null);
        if (!allowed) {
          executedLog.push(`已拒绝(${cmd.raw})`);
          setEouStatus(`🛡️ 已拒绝高风险操作：${cmd.targetDesc || cmd.raw}`);
          return;
        }
      }

      const showCursor = (x: number, y: number, label: string) => {
        setCursor({ visible: true, x, y, label, isOs: true });
        if (cursorTimerRef.current) window.clearTimeout(cursorTimerRef.current);
        cursorTimerRef.current = window.setTimeout(() => {
          setCursor((prev) => ({ ...prev, visible: false }));
        }, 2800);
      };

      if (cmd.verb === 'say' && cmd.text) {
        speakShort(cmd.text);
        setEouStatus(`💬 ${cmd.text}`);
        return;
      }
      if (cmd.verb === 'answer' && cmd.text) {
        setGuideAnswer(cmd.text);
        return;
      }
      if (cmd.verb === 'clear') {
        setGuideAnnotations([]);
        setGuideAnswer(null);
        return;
      }
      if (cmd.verb === 'guide_box' || cmd.verb === 'guide_point' || cmd.verb === 'guide_step') {
        const ann = resolveCommandAnnotation(cmd, elementMap, executedLog.length);
        if (ann) {
          setGuideAnnotations((prev) => [...prev.slice(-8), ann]);
          if (guideClearTimerRef.current) window.clearTimeout(guideClearTimerRef.current);
          guideClearTimerRef.current = window.setTimeout(() => {
            setGuideAnnotations([]);
          }, 18_000);
        }
        return;
      }
      if (cmd.verb === 'open_os' && cmd.target) {
        const isUrl = /^https?:\/\//i.test(cmd.target);
        setEouStatus(`💻 打开系统${isUrl ? '网页' : '应用'}：${cmd.target}`);
        showCursor(window.innerWidth * 0.5, 48, `💻 打开 ${cmd.target}`);
        await fetch('/api/voice-companion/system-action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            isUrl ? { type: 'os.openUrl', url: cmd.target } : { type: 'os.openApp', appName: cmd.target },
          ),
        }).catch(() => undefined);
        executedLog.push(`open "${cmd.target}"`);
        await new Promise((r) => window.setTimeout(r, 300));
        return;
      }

      if (cmd.verb === 'wait') {
        await new Promise((r) => window.setTimeout(r, Math.min(3000, cmd.ms || 500)));
        return;
      }

      // Element Table commands (#N): deterministic, 0ms miss, verifies element is still live.
      if (cmd.verb === 'el_click' && cmd.elementId != null) {
        const el = elementMap.get(cmd.elementId);
        if (!el || !el.isConnected) {
          executedLog.push(`stale_target(#${cmd.elementId})`);
          return;
        }
        const r = el.getBoundingClientRect();
        const vx = Math.round(r.left + r.width / 2);
        const vy = Math.round(r.top + r.height / 2);
        const isDouble = Boolean(cmd.doubleClick);
        showCursor(vx, vy, `⚡ #${cmd.elementId} ${cmd.targetDesc || ''}`);
        setEouStatus(
          isDouble
            ? `⚡ ${isZh ? '双击' : 'Double-click'} #${cmd.elementId} ${cmd.targetDesc || ''}`
            : `⚡ ${isZh ? '点击' : 'Click'} #${cmd.elementId} ${cmd.targetDesc || ''}`,
        );
        // Brief Freefall neon spotlight around the clicked target so the user sees every action clearly.
        const flashId = `flash-${Date.now()}`;
        setGuideAnnotations([{ id: flashId, kind: 'box', x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), label: cmd.targetDesc || `#${cmd.elementId}` }]);
        window.setTimeout(() => setGuideAnnotations((prev) => prev.filter((a) => a.id !== flashId)), 900);
        dispatchSyntheticClick(el, vx, vy, isDouble);
        executedLog.push(`${isDouble ? 'double' : 'press'} #${cmd.elementId}`);
        await new Promise((r) => window.setTimeout(r, 260));
        return;
      }

      if (cmd.verb === 'el_focus' && cmd.elementId != null) {
        const el = elementMap.get(cmd.elementId);
        if (!el || !el.isConnected) {
          executedLog.push(`stale_target(#${cmd.elementId})`);
          return;
        }
        const r = el.getBoundingClientRect();
        const vx = Math.round(r.left + r.width / 2);
        const vy = Math.round(r.top + r.height / 2);
        showCursor(vx, vy, `🎯 聚焦 #${cmd.elementId}`);
        const nodeEl = el.classList.contains('react-flow__node') ? el : el.closest<HTMLElement>('.react-flow__node[data-id]');
        const nodeId = nodeEl?.getAttribute('data-id');
        if (nodeId) {
          useAppStore.getState().selectNode(nodeId);
          useAppStore.getState().requestFocusNode(nodeId);
        } else {
          dispatchSyntheticClick(el, vx, vy, false);
          el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
        }
        executedLog.push(`focus #${cmd.elementId}`);
        await new Promise((r) => window.setTimeout(r, 280));
        return;
      }

      if (cmd.verb === 'el_type' && cmd.elementId != null && cmd.text) {
        const el = elementMap.get(cmd.elementId);
        if (!el || !el.isConnected) {
          executedLog.push(`stale_target(#${cmd.elementId})`);
          return;
        }
        const r = el.getBoundingClientRect();
        showCursor(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2), `⌨️ 输入 #${cmd.elementId}`);
        setEouStatus(`⌨️ 写入 #${cmd.elementId}：${cmd.text.slice(0, 18)}...`);
        dispatchSyntheticClick(el, Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2), false);
        await new Promise((r) => window.setTimeout(r, 80));
        writeTextToElement(el, cmd.text);
        executedLog.push(`type #${cmd.elementId}`);
        await new Promise((r) => window.setTimeout(r, 220));
        return;
      }

      // Freefall Pointer Lane: hand off one visual target to local Dexter-1-0.8B MLX fp16 (~245ms).
      if (cmd.verb === 'pointer' && cmd.target) {
        const crispFrame = captureViewportJpeg();
        if (!crispFrame) return;
        setEouStatus(`🎯 Dexter 视觉定位：${cmd.target.slice(0, 26)}...`);
        const hasHint = typeof cmd.x === 'number' && typeof cmd.y === 'number';
        const hintNormX = hasHint ? cmd.x! / 1000 : 0.5;
        const hintNormY = hasHint ? cmd.y! / 1000 : 0.5;
        const seedCx = hasHint ? hintNormX * 1280 : cursorState.lastCx;
        const seedCy = hasHint ? hintNormY * 720 : cursorState.lastCy;

        let chosenNormX = hintNormX;
        let chosenNormY = hintNormY;
        let dexterMs = 0;
        try {
          const clickRes = await fetch('/api/voice-companion/dexter-click', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jpegBase64: crispFrame,
              task: cmd.target,
              cursorX: seedCx,
              cursorY: seedCy,
            }),
          });
          if (clickRes.ok) {
            const pred = (await clickRes.json()) as { normX: number; normY: number; ms: number };
            dexterMs = pred.ms;
            const drift = hasHint ? Math.hypot(pred.normX - hintNormX, pred.normY - hintNormY) : 0;
            if (!hasHint || drift <= 0.16) {
              chosenNormX = pred.normX;
              chosenNormY = pred.normY;
            }
          }
        } catch {
          // Fall back to hint coordinates if Dexter server is temporarily unavailable.
        }
        cursorState.lastCx = chosenNormX * 1280;
        cursorState.lastCy = chosenNormY * 720;
        const vx = Math.max(4, Math.min(window.innerWidth - 4, Math.round(chosenNormX * window.innerWidth)));
        const vy = Math.max(4, Math.min(window.innerHeight - 4, Math.round(chosenNormY * window.innerHeight)));
        showCursor(vx, vy, `🎯 Dexter (${dexterMs}ms)`);

        const prevPe = hudEl?.style.pointerEvents ?? '';
        if (hudEl) hudEl.style.pointerEvents = 'none';
        const hit = document.elementFromPoint(vx, vy) as HTMLElement | null;
        if (hudEl) hudEl.style.pointerEvents = prevPe;
        if (hit) dispatchSyntheticClick(hit, vx, vy, false);
        executedLog.push(`point "${cmd.target.slice(0, 18)}" @(${Math.round(chosenNormX * 1000)},${Math.round(chosenNormY * 1000)})`);
        await new Promise((r) => window.setTimeout(r, 320));
        return;
      }

      if ((cmd.verb === 'click' || cmd.verb === 'double') && cmd.x != null && cmd.y != null) {
        const vx = Math.max(4, Math.min(window.innerWidth - 4, Math.round((cmd.x / 1000) * window.innerWidth)));
        const vy = Math.max(4, Math.min(window.innerHeight - 4, Math.round((cmd.y / 1000) * window.innerHeight)));
        showCursor(vx, vy, cmd.verb === 'double' ? '👆 双击' : '👆 点击');
        const prevPe = hudEl?.style.pointerEvents ?? '';
        if (hudEl) hudEl.style.pointerEvents = 'none';
        const hit = document.elementFromPoint(vx, vy) as HTMLElement | null;
        if (hudEl) hudEl.style.pointerEvents = prevPe;
        if (hit) dispatchSyntheticClick(hit, vx, vy, cmd.verb === 'double');
        executedLog.push(`${cmd.verb} ${cmd.x} ${cmd.y}`);
        await new Promise((r) => window.setTimeout(r, 280));
        return;
      }

      if (cmd.verb === 'type' && cmd.text) {
        setEouStatus(`⌨️ 输入：${cmd.text.slice(0, 18)}...`);
        writeTextToElement(lastClickedElRef.current, cmd.text);
        executedLog.push(`type "${cmd.text.slice(0, 12)}"`);
        await new Promise((r) => window.setTimeout(r, 220));
        return;
      }

      if (cmd.verb === 'scroll') {
        const vx = Math.round(((cmd.x ?? 500) / 1000) * window.innerWidth);
        const vy = Math.round(((cmd.y ?? 500) / 1000) * window.innerHeight);
        const dy = cmd.dy ?? 360;
        showCursor(vx, vy, dy < 0 ? '🔼 向上滚动' : '🔽 向下滚动');
        const prevPe = hudEl?.style.pointerEvents ?? '';
        if (hudEl) hudEl.style.pointerEvents = 'none';
        const hit = document.elementFromPoint(vx, vy) as HTMLElement | null;
        if (hudEl) hudEl.style.pointerEvents = prevPe;
        const scroller =
          hit?.closest<HTMLElement>('[style*="overflow"], main, .otv-home-scroll, .otv-projects-scroll') ||
          document.scrollingElement;
        if (scroller && 'scrollBy' in scroller) {
          (scroller as HTMLElement).scrollBy({ top: dy, behavior: 'smooth' });
        }
        executedLog.push(`scroll ${dy}`);
        await new Promise((r) => window.setTimeout(r, 240));
        return;
      }

      if (cmd.verb === 'drag' && cmd.x1 != null && cmd.y1 != null && cmd.x2 != null && cmd.y2 != null) {
        const x1 = Math.round((cmd.x1 / 1000) * window.innerWidth);
        const y1 = Math.round((cmd.y1 / 1000) * window.innerHeight);
        const x2 = Math.round((cmd.x2 / 1000) * window.innerWidth);
        const y2 = Math.round((cmd.y2 / 1000) * window.innerHeight);
        showCursor(x1, y1, '✋ 拖动');
        const prevPe = hudEl?.style.pointerEvents ?? '';
        if (hudEl) hudEl.style.pointerEvents = 'none';
        const targetEl = (document.elementFromPoint(x1, y1) as HTMLElement | null) || document.querySelector<HTMLElement>('.react-flow__pane');
        if (hudEl) hudEl.style.pointerEvents = prevPe;
        if (targetEl) {
          targetEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x1, clientY: y1, button: 0 }));
          for (let k = 1; k <= 6; k++) {
            const mx = Math.round(x1 + ((x2 - x1) * k) / 6);
            const my = Math.round(y1 + ((y2 - y1) * k) / 6);
            showCursor(mx, my, '✋ 拖动');
            window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: mx, clientY: my, buttons: 1 }));
            await new Promise((r) => window.setTimeout(r, 32));
          }
          window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x2, clientY: y2, button: 0 }));
        }
        executedLog.push(`drag`);
        await new Promise((r) => window.setTimeout(r, 220));
        return;
      }

      if (cmd.verb === 'key' && cmd.combo) {
        const combo = cmd.combo.toLowerCase();
        setEouStatus(`⌨️ 快捷键：${combo}`);
        if (combo === 'cmd+0' || combo === 'ctrl+0') {
          window.dispatchEvent(new CustomEvent('opentv:voice-canvas', { detail: { op: 'fitView' } }));
        } else if (combo === 'cmd+=' || combo === 'cmd++' || combo === 'ctrl+=' || combo === 'ctrl++') {
          window.dispatchEvent(new CustomEvent('opentv:voice-canvas', { detail: { op: 'zoomIn' } }));
        } else if (combo === 'cmd+-' || combo === 'ctrl+-') {
          window.dispatchEvent(new CustomEvent('opentv:voice-canvas', { detail: { op: 'zoomOut' } }));
        } else if (combo === 'cmd+shift+z' || combo === 'ctrl+shift+z' || combo === 'ctrl+y') {
          useAppStore.getState().redo();
        } else if (combo === 'cmd+z' || combo === 'ctrl+z') {
          useAppStore.getState().undo();
        } else {
          const parts = combo.split('+');
          const keyRaw = parts[parts.length - 1];
          const key =
            keyRaw === 'return' || keyRaw === 'enter'
              ? 'Enter'
              : keyRaw === 'escape' || keyRaw === 'esc'
                ? 'Escape'
                : keyRaw;
          const targetEl = (document.activeElement as HTMLElement | null) || lastClickedElRef.current || document.body;
          targetEl.dispatchEvent(
            new KeyboardEvent('keydown', {
              key,
              metaKey: parts.includes('cmd') || parts.includes('meta'),
              ctrlKey: parts.includes('ctrl') || parts.includes('control'),
              shiftKey: parts.includes('shift'),
              altKey: parts.includes('alt') || parts.includes('option'),
              bubbles: true,
            }),
          );
        }
        executedLog.push(`press ${combo}`);
        await new Promise((r) => window.setTimeout(r, 200));
      }
    },
    [captureViewportJpeg, dispatchSyntheticClick, requestSafetyConfirmation, resolveCommandAnnotation, speakShort, writeTextToElement],
  );

  // Confirm & run a queued Freefall Dry-run preview plan.
  const runDryRunPreviewNow = useCallback(async () => {
    const preview = dryRunPreview;
    if (!preview) return;
    setDryRunPreview(null);
    setGuideAnnotations([]);
    setPhase('acting');
    isDrivingRef.current = true;
    yieldedRef.current = false;
    const hudEl = document.querySelector<HTMLElement>('[data-testid="voice-companion-hud"]');
    const log: string[] = [];
    const cursorState = { lastCx: 640, lastCy: 360 };
    try {
      for (const cmd of preview.commands) {
        if (yieldedRef.current) break;
        await runSingleFreefallCommand(cmd, preview.elementMap, log, cursorState, hudEl);
      }
      setEouStatus(yieldedRef.current ? '✋ 已手动接管暂停' : `✅ 预演计划已执行 (${log.length} 步)`);
    } finally {
      isDrivingRef.current = false;
      setPhase(micDesiredRef.current ? 'listening' : 'idle');
    }
  }, [dryRunPreview, runSingleFreefallCommand]);

  // Freefall Touch-to-Pause (Human Yield): any real mouse click outside the HUD immediately pauses active driving.
  useEffect(() => {
    const onPointerDown = (ev: PointerEvent) => {
      if (!ev.isTrusted || !isDrivingRef.current) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest('[data-testid="voice-companion-hud"]')) return;
      yieldedRef.current = true;
      freefallAbortRef.current?.abort();
      setEouStatus('检测到手动操作，已自动暂停');
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  // Freefall-aligned closed-loop vision executor:
  // Instant Commands (1ms) -> Downscaled 800x450 Frame + DOM Element Table (#N) -> Pluggable VLM Plain-Text Stream ->
  // Dexter Pointer Lane + Safety Gate + Guide/Dry-run + ChangeGate re-observation loop.
  const executeVisionDexterTurn = useCallback(
    async (transcript: string): Promise<boolean> => {
      const cleaned = transcript.trim();
      if (!cleaned) return false;
      const ready = await ensureScreenCapture();
      if (!ready) return false;

      const activeMode = freefallModeRef.current;
      setPhase('acting');
      setDryRunPreview(null);
      setGuideAnnotations([]);
      if (activeMode !== 'guide') setGuideAnswer(null);
      if (activeMode === 'drive') armWatcher(cleaned);

      isDrivingRef.current = activeMode === 'drive';
      yieldedRef.current = false;

      try {
        const hudEl = document.querySelector<HTMLElement>('[data-testid="voice-companion-hud"]');
        const executedLog: string[] = [];
        const cursorState = { lastCx: 640, lastCy: 360 };
        let totalSteps = 0;
        let lastThumb: Uint8Array | null = null;
        let stagnantRounds = 0;

        const maxRounds = activeMode === 'drive' ? 4 : 1;

        for (let round = 1; round <= maxRounds; round++) {
          if (yieldedRef.current) break;

          // Downscale to 800x450 q=0.72 for fast VLM prefill + 96x60 ChangeGate diff.
          const captured = captureFrameAndThumb(screenVideoRef.current, 800, 450, 0.72);
          if (!captured) {
            setEouStatus('请先授权当前画面视野');
            return false;
          }
          if (round > 1) {
            const diff = computeThumbDiffScore(lastThumb, captured.thumb);
            if (diff < 1.5) {
              stagnantRounds += 1;
              if (stagnantRounds >= 2) {
                setEouStatus(`🛑 ChangeGate：画面连续无变化 (Δ=${diff.toFixed(1)})，自动停止循环`);
                break;
              }
            } else {
              stagnantRounds = 0;
            }
          }
          lastThumb = captured.thumb;

          // Build live DOM Accessibility Element Table (#1..#90) for this round.
          const { elements, map: elementMap } = collectVisibleElementTable(90);

          const modelShort = formatShortVisionLabel(
            visionModelSpecRef.current,
            backendStatus?.visionModels || [],
          );
      setEouStatus(
        round === 1
          ? isZh
            ? `规划中 · ${modelShort}`
            : `Planning · ${modelShort}`
          : isZh
            ? `第 ${round} 轮观察画面...`
            : `Observing screen (turn ${round})...`,
      );

      const abortCtrl = new AbortController();
      freefallAbortRef.current = abortCtrl;

      const res = await fetch('/api/voice-companion/freefall-stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transcript: cleaned,
          jpegBase64: captured.jpegBase64,
          elements,
          mode: activeMode,
          modelSpec: visionModelSpecRef.current,
          customLocalUrl: customLocalUrlRef.current,
          history: buildChronologicalHistory(feedRef.current, 2),
          round,
          previousSteps: executedLog,
          locale,
        }),
        signal: abortCtrl.signal,
      });
          if (!res.ok || !res.body) {
            setEouStatus(`规划失败 (HTTP ${res.status})`);
            break;
          }

          const roundCardId = `${Date.now()}-r${round}-a`;
          const userCardId = `${Date.now()}-r${round}-u`;
          let cardInserted = false;
          let roundDone = true;
          let roundSteps = 0;
          let execChain = Promise.resolve();
          const dryRunCollected: FreefallCommand[] = [];

          const ensureCard = (text: string, latencyMs?: number) => {
            if (cardInserted) {
              setFeed((prev) => prev.map((item) => (item.id === roundCardId ? { ...item, text } : item)));
              return;
            }
            cardInserted = true;
            setFeed((prev) => [
              ...(round === 1 ? [{ id: userCardId, role: 'user' as const, text: cleaned }] : []),
              { id: roundCardId, role: 'assistant' as const, text, actions: [], latencyMs },
              ...prev.slice(0, 12),
            ]);
            setLiveTranscript('');
          };

          const appendBadge = (cmd: FreefallCommand) => {
            if (cmd.verb === 'say' || cmd.verb === 'done') return;
            const badge: VoiceAction = {
              type: cmd.verb === 'pointer' ? 'os.openApp' : 'ui.clickText',
              label: cmd.risk === 'confirm' ? `⚠️ ${cmd.label || cmd.raw}` : cmd.label || cmd.raw,
            };
            setFeed((prev) =>
              prev.map((item) =>
                item.id === roundCardId ? { ...item, actions: [...(item.actions || []), badge] } : item,
              ),
            );
          };

          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let ndjsonBuf = '';

          const handleEventLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(trimmed) as Record<string, unknown>;
            } catch {
              return;
            }
            if (msg.type === 'meta') {
              const source = String(msg.source || '');
              const elapsed = typeof msg.elapsedMs === 'number' ? msg.elapsedMs : undefined;
              const reply = typeof msg.reply === 'string' && msg.reply ? msg.reply : undefined;
              if (source === 'instant' && reply) {
                ensureCard(`⚡ ${reply}（1ms 瞬时指令）`, elapsed);
                setEouStatus(`⚡ Instant 瞬时指令 (${elapsed ?? 1}ms)`);
              }
            } else if (msg.type === 'cmd' && msg.cmd && typeof msg.cmd === 'object') {
              const cmd = msg.cmd as FreefallCommand;
              const elapsed = typeof msg.elapsedMs === 'number' ? msg.elapsedMs : undefined;
              if (cmd.verb === 'say' && cmd.text) {
                ensureCard(cmd.text, elapsed);
              } else if (cmd.verb === 'answer' && cmd.text) {
                ensureCard(`📖 ${cmd.text.slice(0, 80)}`, elapsed);
              } else if (!cardInserted) {
                ensureCard(
                  activeMode === 'dry-run'
                    ? '🧪 预演规划中（未执行）...'
                    : activeMode === 'guide'
                      ? '🧭 正在屏幕标注指引...'
                      : `⚡ 首步到达 (${elapsed ?? 0}ms) · 逐行执行中...`,
                  elapsed,
                );
              }
              appendBadge(cmd);
              roundSteps += 1;
              totalSteps += 1;

              if (activeMode === 'dry-run') {
                if (cmd.verb !== 'say') {
                  dryRunCollected.push(cmd);
                  const ann = resolveCommandAnnotation(cmd, elementMap, dryRunCollected.length - 1);
                  if (ann) setGuideAnnotations((prev) => [...prev.slice(-8), ann]);
                }
              } else {
                // Drive or Guide mode: pipeline execution the instant each line arrives!
                execChain = execChain.then(() =>
                  runSingleFreefallCommand(cmd, elementMap, executedLog, cursorState, hudEl),
                );
              }
            } else if (msg.type === 'done') {
              roundDone = msg.done !== false;
              const summary = typeof msg.summary === 'string' && msg.summary.trim() ? msg.summary.trim() : '';
              if (summary) ensureCard(summary);
            } else if (msg.type === 'error' && typeof msg.message === 'string') {
              ensureCard(`规划失败：${msg.message}`);
            }
          };

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            ndjsonBuf += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = ndjsonBuf.indexOf('\n')) !== -1) {
              const line = ndjsonBuf.slice(0, nl);
              ndjsonBuf = ndjsonBuf.slice(nl + 1);
              handleEventLine(line);
            }
          }
          if (ndjsonBuf.trim()) handleEventLine(ndjsonBuf);

          if (activeMode === 'dry-run') {
            if (dryRunCollected.length > 0) {
              setDryRunPreview({ transcript: cleaned, commands: dryRunCollected, elementMap });
              setEouStatus(`🧪 预演就绪 (${dryRunCollected.length} 步) · 点击「确认执行」或取消`);
            } else {
              setEouStatus('🧪 预演完成（无需执行操作）');
            }
            break;
          }

          await execChain;
          if (yieldedRef.current || roundDone || roundSteps === 0) break;
          await new Promise((r) => window.setTimeout(r, 480));
        }

        if (yieldedRef.current) {
          setEouStatus('已手动接管暂停');
        } else if (activeMode === 'guide') {
          setEouStatus(`已在屏幕标注指引 (${totalSteps} 项)`);
        } else if (activeMode === 'drive') {
          setEouStatus(`已完成 (${totalSteps} 步)`);
        }
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError' && yieldedRef.current) {
          setEouStatus('已手动接管暂停');
        } else {
          setEouStatus('执行失败，请重试');
        }
        return true;
      } finally {
        isDrivingRef.current = false;
        freefallAbortRef.current = null;
        setPhase(micDesiredRef.current ? 'listening' : 'idle');
      }
    },
    [armWatcher, ensureScreenCapture, resolveCommandAnnotation, runSingleFreefallCommand],
  );

  const toggleControlMode = useCallback(async () => {
    if (controlMode === 'dexter') {
      screenStreamRef.current?.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
      screenVideoRef.current = null;
      setScreenReady(false);
      setControlMode('bridge');
      setEouStatus('已切回画布快捷语音操控');
      return;
    }
    // Just-In-Time Screen Recording gate on macOS Desktop: never fire a raw error if Screen Recording isn't granted yet.
    const host = getHost();
    if (host.surface === 'desktop' && host.available(nativePermissions)) {
      const res = await host.invoke<NativePermissionSnapshot>(nativePermissions, 'getStatus').catch(() => null);
      if (res?.ok && res.data && !res.data.screenCapture) {
        setOpen(false);
        useAppStore.getState().openSettings('openskydive');
        useAppStore.getState().pushToast(
          isZh
            ? '请先在 OpenSkydive 设置中开启「屏幕录制」权限'
            : 'Enable Screen Recording in Settings -> OpenSkydive first',
          'info',
        );
        setEouStatus(isZh ? '请先开启屏幕录制权限以启用看屏操控' : 'Enable Screen Recording to use screen control');
        return;
      }
    }
    const ok = await ensureScreenCapture();
    if (ok) {
      setControlMode('dexter');
      setOpen(false);
      setEouStatus(isZh ? '看屏操控已开启' : 'Screen control enabled');
    }
  }, [controlMode, ensureScreenCapture]);

  const submitTurn = useCallback(
    async (transcript: string, isFinalPause: boolean, localOnly = false): Promise<boolean> => {
      const cleaned = transcript.trim();
      if (!cleaned) return false;
      if (controlModeRef.current === 'dexter' && isFinalPause && !localOnly) {
        return executeVisionDexterTurn(cleaned);
      }
      // Abort any stale speculative turn check so continuous speech is never blocked.
      turnAbortRef.current?.abort();
      const controller = new AbortController();
      turnAbortRef.current = controller;

      if (!localOnly) {
        setPhase('acting');
        setEouStatus('断句完成 · 正在执行...');
      }
      try {
        const res = await fetch('/api/voice-companion/turn', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            transcript: cleaned,
            isFinalPause,
            localOnly,
            modelSpec: visionModelSpecRef.current,
            context: collectUiContext(),
            history: buildChronologicalHistory(feedRef.current, 2),
          }),
          signal: controller.signal,
        });
        const plan = (await res.json()) as TurnPlanResponse;
        if (controller.signal.aborted) return false;
        if (!plan.turnComplete && !isFinalPause) {
          incompleteClauseRef.current = plan.reason === 'local_incomplete_clause';
          setPhase('waiting_eou');
          setEouStatus(
            incompleteClauseRef.current
              ? '检测到半句停顿 · 继续说，我在等你...'
              : '听完这一句中 · 停顿片刻自动执行...',
          );
          return false;
        }

        commitResolvedPlan(cleaned, plan, false);
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return false;
        }
        setEouStatus('规划请求失败，请重试');
        setPhase(micDesiredRef.current ? 'listening' : 'idle');
        return true;
      }
    },
    [collectUiContext, commitResolvedPlan, executeVisionDexterTurn],
  );

  // Incrementally fire completed clauses as soon as a comma/period lands (while still speaking).
  const tryExecuteFinishedClauses = useCallback(
    async (fullText: string): Promise<string> => {
      const { finished, remainder } = extractFinishedClauses(fullText);
      while (executedClauseCountRef.current < finished.length) {
        const idx = executedClauseCountRef.current;
        const clause = finished[idx].trim();
        const committed = await submitTurn(clause, false, true);
        if (committed) {
          executedClauseCountRef.current = idx + 1;
        } else {
          // Not a local fast-rule clause (keep it intact for final LLM commit).
          break;
        }
      }
      if (executedClauseCountRef.current > 0) {
        const unexecuted = finished.slice(executedClauseCountRef.current).join('') + remainder;
        return unexecuted.trim();
      }
      return fullText.trim();
    },
    [submitTurn],
  );

  const cancelSpeculative = useCallback(() => {
    if (specTimerRef.current) {
      window.clearTimeout(specTimerRef.current);
      specTimerRef.current = null;
    }
    if (commitTimerRef.current) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    specAbortRef.current?.abort();
    specAbortRef.current = null;
    specPlanRef.current = null;
    specPromiseRef.current = null;
  }, []);

  const clearBrowserTimers = useCallback(() => {
    if (browserTurnTimerRef.current) {
      window.clearTimeout(browserTurnTimerRef.current);
      browserTurnTimerRef.current = null;
    }
    if (browserFinalTimerRef.current) {
      window.clearTimeout(browserFinalTimerRef.current);
      browserFinalTimerRef.current = null;
    }
  }, []);

  const stopMic = useCallback(() => {
    cancelStart();
    setMicNotice(null);
    micDesiredRef.current = false;
    clearBrowserTimers();
    cancelSpeculative();
    if (wsRef.current) {
      try {
        wsRef.current.onclose = null;
        wsRef.current.close();
      } catch {
        // Ignore close errors.
      }
      wsRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.onend = null;
        recognitionRef.current.stop();
      } catch {
        // Ignore stop errors.
      }
      recognitionRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    chunksRef.current = [];
    preRollRef.current = [];
    browserAccumRef.current = '';
    streamTextRef.current = '';
    speechActiveRef.current = false;
    shortPauseCheckedRef.current = false;
    voiceChunkStreakRef.current = 0;
    peakRmsRef.current = 0;
    lastInterimAtRef.current = 0;
    incompleteClauseRef.current = false;
    executedClauseCountRef.current = 0;
    setMicOn(false);
    setPhase('idle');
    setLevels([4, 6, 8, 5, 7, 5, 4]);
    setEouStatus('已停止收音 · 点击「一键连麦」或按 ⌥Space');
  }, [cancelSpeculative, cancelStart, clearBrowserTimers, setMicNotice]);

  const transcribeCurrentBuffer = useCallback(async (purpose: 'speech' | 'polish' = 'speech'): Promise<{ text: string; ms: number } | null> => {
    const ctx = audioCtxRef.current;
    if (!ctx || chunksRef.current.length === 0) return { text: '', ms: 0 };
    const pcm = resampleToInt16(chunksRef.current, ctx.sampleRate);
    if (pcm.length < SAMPLE_RATE_TARGET * 0.3) return { text: '', ms: 0 };
    const wav = encodeWav16k(pcm);
    const res = await voiceApi.transcribeVoice(wav);
    if (ctx !== audioCtxRef.current) return null;
    if (res.status === 503) {
      if (purpose === 'polish') return null;
      stopMic();
      setLiveTranscript('');
      setMicNotice('model');
      return null;
    }
    if (!res.ok) return { text: '', ms: 0 };
    return (await res.json()) as { text: string; ms: number };
  }, [setMicNotice, stopMic]);

  const startWaveformVisualizer = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      streamRef.current = stream;
      audioCtxRef.current = ctx;
      processor.onaudioprocess = (ev) => {
        const input = ev.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const amp = Math.min(20, Math.max(3, Math.round(rms * 340)));
        setLevels([
          Math.max(3, Math.round(amp * 0.5)),
          Math.max(3, Math.round(amp * 0.85)),
          amp,
          Math.max(3, Math.round(amp * 0.95)),
          Math.max(3, Math.round(amp * 0.7)),
          Math.max(3, Math.round(amp * 0.55)),
          Math.max(3, Math.round(amp * 0.4)),
        ]);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
    } catch {
      // Waveform is optional when using browser speech recognition.
    }
  }, []);

  const startBrowserStt = useCallback(async () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setSttEngine('local');
      setEouStatus('当前浏览器不支持原生流式语音，已切到本地语音');
      return;
    }
    micDesiredRef.current = true;
    browserAccumRef.current = '';
    setMicOn(true);
    setPhase('listening');
    setEouStatus(
      isZh
        ? '浏览器流式语音聆听中 · 逐字实时识别 + 智能断句'
        : 'Browser streaming speech listening · live interim transcription',
    );
    void startWaveformVisualizer();

    const launch = () => {
      if (!micDesiredRef.current) return;
      const rec = new Ctor();
      rec.lang = isZh ? 'zh-CN' : 'en-US';
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      recognitionRef.current = rec;

      let committedCount = 0;
      rec.onresult = (ev) => {
        if (speakingTtsRef.current) return;
        let finalPart = '';
        let interimPart = '';
        for (let i = committedCount; i < ev.results.length; i++) {
          const item = ev.results[i];
          const text = item[0]?.transcript || '';
          if (item.isFinal) {
            finalPart += text;
            committedCount = i + 1;
          } else {
            interimPart += text;
          }
        }
        if (finalPart) {
          browserAccumRef.current = `${browserAccumRef.current}${finalPart}`.trim();
        }
        const combined = `${browserAccumRef.current}${interimPart}`.trim();
        if (!combined) return;

        setLiveTranscript(combined);
        setPhase('listening');
        // Speaker kept talking — immediately cancel any speculative turn check (Freefall early-discard pattern).
        turnAbortRef.current?.abort();
        clearBrowserTimers();

        // Short pause (380ms): run local <1ms fast-rule probe only — never blocks FINAL_PAUSE.
        browserTurnTimerRef.current = window.setTimeout(() => {
          if (!combined) return;
          void submitTurn(combined, false, true).then((committed) => {
            if (committed) {
              browserAccumRef.current = '';
              clearBrowserTimers();
              try {
                rec.stop();
              } catch {
                // Restart cleanly on next utterance via onend.
              }
            } else if (incompleteClauseRef.current) {
              // Extend pause window for incomplete trailing clauses (e.g. "...希望这个角色能够").
              if (browserFinalTimerRef.current) window.clearTimeout(browserFinalTimerRef.current);
              browserFinalTimerRef.current = window.setTimeout(() => {
                if (!combined) return;
                clearBrowserTimers();
                void submitTurn(combined, true, false).then(() => {
                  browserAccumRef.current = '';
                  try {
                    rec.stop();
                  } catch {
                    // Restart cleanly via onend.
                  }
                });
              }, INCOMPLETE_PAUSE_MS - SHORT_PAUSE_MS);
            }
          });
        }, SHORT_PAUSE_MS);

        // Final pause (850ms): unconditionally commit complex / compound sentences via LLM.
        browserFinalTimerRef.current = window.setTimeout(() => {
          if (!combined) return;
          clearBrowserTimers();
          void submitTurn(combined, true, false).then(() => {
            browserAccumRef.current = '';
            try {
              rec.stop();
            } catch {
              // Restart cleanly via onend.
            }
          });
        }, FINAL_PAUSE_MS);
      };

      rec.onerror = (ev) => {
        if (ev.error === 'not-allowed') {
          setEouStatus('麦克风权限被拒绝，请在浏览器地址栏允许麦克风');
          stopMic();
        } else if (ev.error === 'network') {
          setEouStatus('浏览器语音网络不可用，可点顶部切到「本地 Whisper」');
        }
      };

      rec.onend = () => {
        if (micDesiredRef.current) {
          window.setTimeout(launch, 120);
        }
      };

      try {
        rec.start();
      } catch {
        // Ignore rapid restart error.
      }
    };

    launch();
  }, [clearBrowserTimers, startWaveformVisualizer, stopMic, submitTurn]);

  const startWhisperStt = useCallback(async (signal: AbortSignal) => {
    try {
      const { stream, ctx, source, processor } = await openVoiceCapture(signal);
      micDesiredRef.current = true;
      streamRef.current = stream;
      audioCtxRef.current = ctx;
      chunksRef.current = [];
      preRollRef.current = [];
      speechActiveRef.current = false;
      shortPauseCheckedRef.current = false;
      setMicOn(true);
      setPhase('listening');
      setEouStatus('本地 SenseVoice 实时聆听中（离线中文高准 + 防切字头）');

      processor.onaudioprocess = (ev) => {
        if (ctx !== audioCtxRef.current || speakingTtsRef.current) return;
        const input = new Float32Array(ev.inputBuffer.getChannelData(0));
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const now = performance.now();

        const amp = Math.min(20, Math.max(3, Math.round(rms * 340)));
        setLevels([
          Math.max(3, Math.round(amp * 0.5)),
          Math.max(3, Math.round(amp * 0.85)),
          amp,
          Math.max(3, Math.round(amp * 0.95)),
          Math.max(3, Math.round(amp * 0.7)),
          Math.max(3, Math.round(amp * 0.55)),
          Math.max(3, Math.round(amp * 0.4)),
        ]);

        if (!speechActiveRef.current) {
          preRollRef.current.push(input);
          if (preRollRef.current.length > PRE_ROLL_CHUNKS) preRollRef.current.shift();
          if (rms >= VAD_RMS_THRESHOLD) {
            voiceChunkStreakRef.current += 1;
            peakRmsRef.current = Math.max(peakRmsRef.current, rms);
            if (voiceChunkStreakRef.current >= VAD_MIN_SPEECH_CHUNKS && peakRmsRef.current >= VAD_PEAK_MIN_RMS) {
              speechActiveRef.current = true;
              speechStartAtRef.current = now;
              lastVoiceAtRef.current = now;
              chunksRef.current = [...preRollRef.current];
              preRollRef.current = [];
              shortPauseCheckedRef.current = false;
              setPhase('listening');
            }
          } else {
            voiceChunkStreakRef.current = 0;
            peakRmsRef.current = 0;
          }
          return;
        }

        if (rms >= VAD_RMS_THRESHOLD) {
          lastVoiceAtRef.current = now;
          chunksRef.current.push(input);

          if (!busyRef.current && now - lastInterimAtRef.current > INTERIM_INTERVAL_MS) {
            lastInterimAtRef.current = now;
            busyRef.current = true;
            void transcribeCurrentBuffer()
              .then(async result => {
                if (!result || ctx !== audioCtxRef.current) return;
                const { text } = result;
                if (!text) return;
                setLiveTranscript(text);
                // Execute any clause that already ended with a comma/period right away!
                await tryExecuteFinishedClauses(text);
              })
              .finally(() => {
                busyRef.current = false;
              });
          }

          if (now - speechStartAtRef.current > MAX_UTTERANCE_MS && !busyRef.current) {
            busyRef.current = true;
            void transcribeCurrentBuffer()
              .then(async result => {
                if (!result || ctx !== audioCtxRef.current) return;
                const { text } = result;
                chunksRef.current = [];
                speechActiveRef.current = false;
                if (text) {
                  setLiveTranscript(text);
                  const tail = await tryExecuteFinishedClauses(text);
                  executedClauseCountRef.current = 0;
                  if (tail) await submitTurn(tail, true, false);
                } else {
                  executedClauseCountRef.current = 0;
                }
              })
              .finally(() => {
                busyRef.current = false;
              });
          }
          return;
        }

        if (speechActiveRef.current) {
          const silenceMs = now - lastVoiceAtRef.current;
          const commitWaitMs = incompleteClauseRef.current ? INCOMPLETE_PAUSE_MS : FINAL_PAUSE_MS;
          if (silenceMs < commitWaitMs) {
            chunksRef.current.push(input);
          }

          if (silenceMs >= SHORT_PAUSE_MS && !shortPauseCheckedRef.current && !busyRef.current) {
            shortPauseCheckedRef.current = true;
            busyRef.current = true;
            void transcribeCurrentBuffer()
              .then(async result => {
                if (!result || ctx !== audioCtxRef.current) return;
                const { text } = result;
                if (!text) return;
                setLiveTranscript(text);
                const tail = await tryExecuteFinishedClauses(text);
                if (!tail) {
                  chunksRef.current = [];
                  speechActiveRef.current = false;
                  voiceChunkStreakRef.current = 0;
                  peakRmsRef.current = 0;
                  executedClauseCountRef.current = 0;
                  setLiveTranscript('');
                  return;
                }
                const committed = await submitTurn(tail, false, true);
                if (committed) {
                  chunksRef.current = [];
                  speechActiveRef.current = false;
                  voiceChunkStreakRef.current = 0;
                  peakRmsRef.current = 0;
                  executedClauseCountRef.current = 0;
                }
              })
              .finally(() => {
                busyRef.current = false;
              });
          } else if (silenceMs >= commitWaitMs && !busyRef.current) {
            busyRef.current = true;
            void transcribeCurrentBuffer()
              .then(async result => {
                if (!result || ctx !== audioCtxRef.current) return;
                const { text } = result;
                chunksRef.current = [];
                speechActiveRef.current = false;
                voiceChunkStreakRef.current = 0;
                peakRmsRef.current = 0;
                shortPauseCheckedRef.current = false;
                incompleteClauseRef.current = false;
                if (text) {
                  setLiveTranscript(text);
                  const tail = await tryExecuteFinishedClauses(text);
                  executedClauseCountRef.current = 0;
                  if (tail) {
                    await submitTurn(tail, true, false);
                  } else {
                    setLiveTranscript('');
                    setPhase('listening');
                  }
                } else {
                  executedClauseCountRef.current = 0;
                  setPhase('listening');
                  setEouStatus('本地 SenseVoice 聆听中 · 请说话');
                }
              })
              .finally(() => {
                busyRef.current = false;
              });
          }
        }
      };

      source.connect(processor);
      processor.connect(ctx.destination);
    } catch (err) {
      if (signal.aborted) return;
      setEouStatus(err instanceof Error ? `麦克风启动失败：${err.message}` : '麦克风启动失败');
    }
  }, [submitTurn, transcribeCurrentBuffer, tryExecuteFinishedClauses]);

  // True streaming WebSocket ASR (sherpa-onnx Zipformer ~8ms/frame) + 250ms Speculative MLX Pre-flight.
  const startStreamingAsr = useCallback(async (status: VoiceStatus, signal: AbortSignal) => {
    let socket: WebSocket | undefined;
    try {
      const ws = await connectStreamingAsr(signal, status.streamingAsrWsUrl);
      socket = ws;
      const { stream, ctx, source, processor } = await openVoiceCapture(signal, ws);
      micDesiredRef.current = true;
      wsRef.current = ws;
      streamRef.current = stream;
      audioCtxRef.current = ctx;
      preRollRef.current = [];
      streamTextRef.current = '';
      speechActiveRef.current = false;
      voiceChunkStreakRef.current = 0;
      peakRmsRef.current = 0;
      setMicOn(true);
      setPhase('listening');
      setEouStatus('⚡ 流式 Zipformer + 本地 MLX 预推演就绪 · 边说边识别');

      const resetStreamUtterance = () => {
        cancelSpeculative();
        streamTextRef.current = '';
        consumedLengthRef.current = 0;
        lastIncSentLenRef.current = 0;
        incInFlightRef.current = false;
        chunksRef.current = [];
        executedClauseCountRef.current = 0;
        speechActiveRef.current = false;
        voiceChunkStreakRef.current = 0;
        peakRmsRef.current = 0;
        incompleteClauseRef.current = false;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'reset' }));
        }
      };

      const getUnconsumedTail = (fullText: string): string => {
        const offset = Math.min(consumedLengthRef.current, fullText.length);
        return fullText.slice(offset).trim();
      };

      // Polish buffered utterance through local SenseVoice (~60ms) when nothing has been consumed mid-stream yet.
      let canPolish = status.sensevoiceReady;
      const polishWithSenseVoice = async (fallbackText: string): Promise<string> => {
        if (!canPolish || consumedLengthRef.current > 0 || chunksRef.current.length < 4) return fallbackText;
        try {
          const result = await transcribeCurrentBuffer('polish');
          if (!result) canPolish = false;
          const text = result?.text;
          return text && text.trim().length >= 2 ? text.trim() : fallbackText;
        } catch {
          return fallbackText;
        }
      };

      const scheduleCommit = (snapshotFullText: string, waitMs: number) => {
        if (commitTimerRef.current) window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = window.setTimeout(async () => {
          const latestFull = streamTextRef.current.trim();
          if (!latestFull || latestFull !== snapshotFullText) return;
          const remaining = getUnconsumedTail(latestFull);
          if (!remaining) {
            resetStreamUtterance();
            setLiveTranscript('');
            setPhase('listening');
            return;
          }

          // 1. Zero-ms Speculative Hit: plan was already computed while user paused!
          if (specPlanRef.current && specPlanRef.current.transcript === remaining && specPlanRef.current.plan.turnComplete) {
            const hitPlan = specPlanRef.current.plan;
            const cleanDisplay = await polishWithSenseVoice(remaining);
            if (wsRef.current !== ws) return;
            resetStreamUtterance();
            commitResolvedPlan(cleanDisplay, hitPlan, true);
            return;
          }

          // 2. Speculative request still in-flight for this exact tail: await remaining ms without duplicating.
          if (specPromiseRef.current && specPromiseRef.current.transcript === remaining) {
            setPhase('acting');
            setEouStatus('⚡ 等待预推演收尾...');
            const resolved = await specPromiseRef.current.promise;
            if (streamTextRef.current.trim() !== latestFull) return;
            if (resolved && resolved.turnComplete) {
              const cleanDisplay = await polishWithSenseVoice(remaining);
              if (wsRef.current !== ws) return;
              resetStreamUtterance();
              commitResolvedPlan(cleanDisplay, resolved, true);
              return;
            }
          }

          // 3. Final commit on remaining unconsumed tail via local MLX (or AMR fallback).
          const polished = await polishWithSenseVoice(remaining);
          if (streamTextRef.current.trim() !== latestFull) return;
          resetStreamUtterance();
          await submitTurn(polished, true, false);
        }, waitMs);
      };

      ws.onmessage = (ev) => {
        if (!micDesiredRef.current || speakingTtsRef.current) return;
        let msg: { type?: string; text?: string; isEndpoint?: boolean; decodeMs?: number };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return;
        }
        if (msg.type !== 'partial') return;
        const text = (msg.text || '').trim();
        if (!text || text === streamTextRef.current) return;

        // Reject single-char noise blips except emergency "停".
        if (text.length <= 1 && text !== '停') return;

        // Speaker produced new tokens: immediately abort any stale speculative pre-flight!
        cancelSpeculative();
        streamTextRef.current = text;
        const unconsumed = getUnconsumedTail(text);
        setLiveTranscript(unconsumed || text);
        setPhase('listening');

        // Pure model-driven incremental splitting while speaking:
        // trigger once the unconsumed buffer has >= 10 chars (throttled 500ms) so completed
        // commands execute live while you keep talking, without slicing short 6-char half-phrases.
        const nowMs = performance.now();
        if (
          controlModeRef.current === 'bridge' &&
          unconsumed.length >= 10 &&
          unconsumed.length - lastIncSentLenRef.current >= 5 &&
          !incInFlightRef.current &&
          nowMs - lastIncAtRef.current >= 500
        ) {
          incInFlightRef.current = true;
          lastIncSentLenRef.current = unconsumed.length;
          lastIncAtRef.current = nowMs;
          const incOffsetAtCall = consumedLengthRef.current;
          const incSnapshot = unconsumed;

          void fetch('/api/voice-companion/turn', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              transcript: incSnapshot,
              isFinalPause: false,
              incremental: true,
              context: collectUiContext(),
              history: buildChronologicalHistory(feedRef.current, 2),
            }),
          })
            .then((r) => (r.ok ? (r.json() as Promise<TurnPlanResponse>) : null))
            .then((plan) => {
              if (!plan || consumedLengthRef.current !== incOffsetAtCall) return;
              if (plan.actions.length > 0 && plan.consumed && plan.consumed.length >= 3) {
                const idx = incSnapshot.indexOf(plan.consumed);
                const advanceBy = idx >= 0 ? idx + plan.consumed.length : Math.min(incSnapshot.length, plan.consumed.length);
                consumedLengthRef.current = Math.min(streamTextRef.current.length, incOffsetAtCall + advanceBy);
                lastIncSentLenRef.current = 0;
                const nextTail = getUnconsumedTail(streamTextRef.current);
                setLiveTranscript(nextTail);
                commitResolvedPlan(plan.consumed, plan, false, Boolean(nextTail || plan.waiting));
              }
            })
            .catch(() => undefined)
            .finally(() => {
              incInFlightRef.current = false;
            });
        }

        // At 320ms silence: polish with local SenseVoice (~60ms) + LiveKit 6ms EOU gate!
        specTimerRef.current = window.setTimeout(async () => {
          const snapshotFull = streamTextRef.current.trim();
          if (!snapshotFull || snapshotFull !== text) return;
          const offsetAtSpec = consumedLengthRef.current;
          const tailBeforePolish = getUnconsumedTail(snapshotFull);
          if (!tailBeforePolish) return;
          const polished = await polishWithSenseVoice(tailBeforePolish);
          if (streamTextRef.current.trim() !== snapshotFull || consumedLengthRef.current !== offsetAtSpec) return;
          if (polished !== tailBeforePolish) {
            setLiveTranscript(polished);
          }

          // In Vision+Dexter mode: run dedicated 6ms LiveKit EOU probability gate first!
          if (controlModeRef.current === 'dexter') {
            try {
              const eouRes = await fetch('/api/voice-companion/eou', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: polished,
                  history: buildChronologicalHistory(feedRef.current, 2),
                }),
              });
              const eou = (await eouRes.json()) as { probability: number; complete: boolean; ms: number };
              if (streamTextRef.current.trim() !== snapshotFull) return;
              if (!eou.complete) {
                incompleteClauseRef.current = true;
                setPhase('waiting_eou');
                setEouStatus(`LiveKit EOU ${eou.probability.toFixed(2)} (${eou.ms}ms) · 继续说，我在等你...`);
                scheduleCommit(snapshotFull, INCOMPLETE_PAUSE_MS - SPECULATIVE_PAUSE_MS);
              } else {
                setPhase('waiting_eou');
                setEouStatus(`LiveKit EOU ${eou.probability.toFixed(2)} (${eou.ms}ms) ✓ · 准备视觉 Dexter 执行`);
              }
            } catch {
              // Fall back to standard commit timer.
            }
            return;
          }

          const controller = new AbortController();
          specAbortRef.current = controller;

          const p: Promise<TurnPlanResponse | null> = fetch('/api/voice-companion/turn', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              transcript: polished,
              isFinalPause: false,
              speculative: true,
              context: collectUiContext(),
              history: buildChronologicalHistory(feedRef.current, 2),
            }),
            signal: controller.signal,
          })
            .then((r) => (r.ok ? (r.json() as Promise<TurnPlanResponse>) : null))
            .then((plan) => {
              if (!plan || controller.signal.aborted || streamTextRef.current.trim() !== snapshotFull) {
                return null;
              }
              if (plan.source === 'emergency-stop' && plan.turnComplete) {
                resetStreamUtterance();
                commitResolvedPlan(polished, plan, false);
                return null;
              }
              if (plan.actions.length > 0 && plan.waiting) {
                const rawConsumed = (plan.consumed || '').trim();
                const strippedConsumedLen = rawConsumed.replace(/[，,。！？!?\s]/g, '').length;
                const advanceBy = Math.min(tailBeforePolish.length, Math.max(3, strippedConsumedLen));
                consumedLengthRef.current = Math.min(streamTextRef.current.length, offsetAtSpec + advanceBy);
                lastIncSentLenRef.current = 0;
                const nextTail = getUnconsumedTail(streamTextRef.current);
                setLiveTranscript(nextTail);
                commitResolvedPlan(rawConsumed || polished, plan, false, true);
                if (nextTail) {
                  scheduleCommit(snapshotFull, INCOMPLETE_PAUSE_MS - SPECULATIVE_PAUSE_MS);
                }
                return null;
              }
              if (plan.turnComplete && !plan.waiting && plan.actions.length > 0) {
                specPlanRef.current = { transcript: tailBeforePolish, plan };
                setPhase('waiting_eou');
                const eouTag = typeof plan.eouProbability === 'number' ? `EOU ${plan.eouProbability.toFixed(2)} · ` : '';
                setEouStatus(`⚡ ${eouTag}预推演就绪 (${plan.latencyMs}ms) · 停顿即 0ms 瞬发`);
              } else if (
                plan.waiting ||
                plan.reason === 'livekit_eou_incomplete' ||
                plan.reason === 'local_incomplete_clause' ||
                plan.reason === 'model_waiting_tail'
              ) {
                incompleteClauseRef.current = true;
                setPhase('waiting_eou');
                const eouTag =
                  typeof plan.eouProbability === 'number'
                    ? `LiveKit EOU ${plan.eouProbability.toFixed(2)} (${plan.eouMs ?? 6}ms)`
                    : '检测到半句停顿';
                setEouStatus(`${eouTag} · 继续说，我在等你...`);
                scheduleCommit(snapshotFull, INCOMPLETE_PAUSE_MS - SPECULATIVE_PAUSE_MS);
              }
              return plan;
            })
            .catch(() => null);

          specPromiseRef.current = { transcript: tailBeforePolish, promise: p };
        }, SPECULATIVE_PAUSE_MS);

        // At 580ms silence: execute pre-computed plan in 0ms!
        scheduleCommit(text, STREAM_COMMIT_MS);
      };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        stopMic();
        setLiveTranscript('');
        setMicNotice(status.sensevoiceReady || status.whisperReady ? 'unreachable' : 'model');
      };
      processor.onaudioprocess = (ev) => {
        if (ctx !== audioCtxRef.current || speakingTtsRef.current) return;
        const input = new Float32Array(ev.inputBuffer.getChannelData(0));
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const now = performance.now();

        const amp = Math.min(20, Math.max(3, Math.round(rms * 340)));
        setLevels([
          Math.max(3, Math.round(amp * 0.5)),
          Math.max(3, Math.round(amp * 0.85)),
          amp,
          Math.max(3, Math.round(amp * 0.95)),
          Math.max(3, Math.round(amp * 0.7)),
          Math.max(3, Math.round(amp * 0.55)),
          Math.max(3, Math.round(amp * 0.4)),
        ]);

        if (!speechActiveRef.current) {
          preRollRef.current.push(input);
          if (preRollRef.current.length > PRE_ROLL_CHUNKS) preRollRef.current.shift();
          if (rms >= VAD_RMS_THRESHOLD) {
            voiceChunkStreakRef.current += 1;
            peakRmsRef.current = Math.max(peakRmsRef.current, rms);
            if (voiceChunkStreakRef.current >= VAD_MIN_SPEECH_CHUNKS && peakRmsRef.current >= VAD_PEAK_MIN_RMS) {
              speechActiveRef.current = true;
              lastVoiceAtRef.current = now;
              chunksRef.current = [...preRollRef.current];
              if (ws.readyState === WebSocket.OPEN) {
                const prePcm = resampleToInt16(preRollRef.current, ctx.sampleRate);
                if (prePcm.length > 0) ws.send(prePcm.buffer);
              }
              preRollRef.current = [];
            }
          } else {
            voiceChunkStreakRef.current = 0;
            peakRmsRef.current = 0;
          }
          return;
        }

        if (rms >= VAD_RMS_THRESHOLD) {
          lastVoiceAtRef.current = now;
        }
        chunksRef.current.push(input);
        // Stream every ~42ms audio frame live to Zipformer while active (and during trailing silence so final tokens flush).
        if (ws.readyState === WebSocket.OPEN) {
          const pcm = resampleToInt16([input], ctx.sampleRate);
          if (pcm.length > 0) ws.send(pcm.buffer);
        }
        // If user went completely silent for >2.2s with no text recognized, drop back to idle gate.
        if (now - lastVoiceAtRef.current > 2_200 && !streamTextRef.current) {
          speechActiveRef.current = false;
          voiceChunkStreakRef.current = 0;
          peakRmsRef.current = 0;
        }
      };

      source.connect(processor);
      processor.connect(ctx.destination);
    } catch {
      if (signal.aborted) return;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.close();
        setMicNotice('microphone');
        return;
      }
      if (!status.sensevoiceReady && !status.whisperReady) {
        setMicNotice('model');
        return;
      }
      await startWhisperStt(signal);
      if (!signal.aborted) setSttEngine('local');
    }
  }, [
    cancelSpeculative,
    collectUiContext,
    commitResolvedPlan,
    setMicNotice,
    startWhisperStt,
    stopMic,
    submitTurn,
    transcribeCurrentBuffer,
    tryExecuteFinishedClauses,
  ]);

  const startMic = useCallback(async () => {
    if (micDesiredRef.current) return;
    if (sttEngine === 'browser' && browserSttAvailable) return startBrowserStt();
    await checkVoiceInput(async (status, signal) => {
      setBackendStatus(status);
      if (sttEngine === 'stream' && canTryStreaming(status)) {
        await startStreamingAsr(status, signal);
      } else {
        await startWhisperStt(signal);
        if (!signal.aborted && sttEngine === 'stream') setSttEngine('local');
      }
    });
  }, [browserSttAvailable, checkVoiceInput, startBrowserStt, startStreamingAsr, startWhisperStt, sttEngine]);

  const toggleSttEngine = useCallback(() => {
    const order: SttEngine[] = browserSttAvailable ? ['stream', 'local', 'browser'] : ['stream', 'local'];
    const next = order[(order.indexOf(sttEngine) + 1) % order.length];
    const wasOn = micOn;
    if (wasOn) stopMic();
    setSttEngine(next);
    writeOpenSkydivePrefs({ sttEngine: next });
    setEouStatus(
      next === 'stream'
        ? isZh
          ? '已切至本机流式语音 (Zipformer)'
          : 'Switched to local streaming ASR (Zipformer)'
        : next === 'browser'
          ? isZh
            ? '已切至浏览器原生语音识别'
            : 'Switched to browser speech recognition'
          : isZh
            ? '已切至本机整句精修 (SenseVoice)'
            : 'Switched to local utterance ASR (SenseVoice)',
    );
  }, [browserSttAvailable, isZh, micOn, stopMic, sttEngine]);

  const micActive = micOn || micNotice === 'checking';
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.repeat) return;
      if (ev.altKey && ev.code === 'Space') {
        if (pillHidden || getHost().platform === 'win32') return;
        const target = ev.composedPath()[0];
        if (target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable)) return;
        ev.preventDefault();
        if (pillCollapsed) {
          setPillCollapsed(false);
          writeOpenSkydivePrefs({ collapsed: false });
        }
        setOpen(true);
        if (micActive) stopMic();
        else void startMic();
        return;
      }
      if (ev.key === 'Escape') {
        // The first active Esc can end driving or dismiss the last confirmation.
        const now = performance.now();
        const doubleEscape = lastEscAtRef.current !== null && now - lastEscAtRef.current < 450;
        if (!doubleEscape && !micActive && !isDrivingRef.current && !pendingConfirm) {
          lastEscAtRef.current = null;
          return;
        }
        if (isDrivingRef.current) {
          yieldedRef.current = true;
          freefallAbortRef.current?.abort();
          setEouStatus('已按 Esc 暂停');
        }
        if (pendingConfirm) {
          pendingConfirm.resolve(false);
          setPendingConfirm(null);
        }
        if (doubleEscape) {
          lastEscAtRef.current = null;
          stopMic();
          setGuideAnnotations([]);
          setGuideAnswer(null);
          setDryRunPreview(null);
          const s = useAppStore.getState();
          const pid = s.activeProjectId;
          const cid = s.activeCanvasId;
          const sid = pid ? (cid ? s.activeSessionId[canvasKey(pid, cid)] : undefined) || s.activeSessionId[pid] : undefined;
          if (pid && sid) void s.stopAgentSession(pid, sid).catch(() => undefined);
          s.pushToast(isZh ? '已急停 OpenSkydive 与 Agent' : 'Emergency stopped OpenSkydive & Agent', 'info');
        } else {
          lastEscAtRef.current = now;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isZh, micActive, pendingConfirm, pillCollapsed, pillHidden, startMic, stopMic]);

  useEffect(() => stopMic, [stopMic]);

  const phaseLabel =
    phase === 'listening'
      ? isZh
        ? '聆听中'
        : 'Listening'
      : phase === 'waiting_eou'
        ? isZh
          ? '等你说完'
          : 'Waiting'
        : phase === 'acting'
          ? isZh
            ? '执行中'
            : 'Acting'
          : isZh
            ? '待机'
            : 'Ready';

  const orbClass =
    phase === 'listening'
      ? 'is-listening'
      : phase === 'waiting_eou'
        ? 'is-waiting'
        : phase === 'acting'
          ? 'is-acting'
          : '';

  const handleSelectVisionModel = useCallback((spec: string) => {
    setVisionModelSpec(spec);
    writeOpenSkydivePrefs({ visionModelSpec: spec });
  }, []);

  const handleChangeLocalUrl = useCallback((url: string) => {
    setCustomLocalUrl(url);
    writeOpenSkydivePrefs({ customLocalUrl: url });
  }, []);

  const handleSelectMode = useCallback((mode: FreefallMode) => {
    setFreefallMode(mode);
    writeOpenSkydivePrefs({ mode });
  }, []);

  const handleToggleTts = useCallback(() => {
    setTtsOn((prev) => {
      const next = !prev;
      writeOpenSkydivePrefs({ ttsOn: next });
      return next;
    });
  }, []);

  const availableVisionModels: FreefallModelOption[] = backendStatus?.visionModels || [
    {
      spec: 'provider:opendesign-account:opendesign:deepseek-v4-flash-vision-exp',
      label: 'DeepSeek V4 Flash Vision',
      vendor: 'provider',
      group: 'opendesign',
      groupLabel: 'OpenDesign 云端账号',
      model: 'opendesign:deepseek-v4-flash-vision-exp',
      available: true,
      note: '极速看屏 · 推荐',
    },
    {
      spec: 'builtin-local:qwen2.5-vl-7b',
      label: 'Qwen2.5-VL-7B (内置纯离线)',
      vendor: 'builtin-local',
      group: 'local-builtin',
      groupLabel: '内置纯离线本地视觉（免 Ollama）',
      model: 'qwen2.5-vl-7b-4bit',
      available: false,
      note: '免装 Ollama',
    },
  ];

  const groupedVisionModels = useMemo(() => {
    const order: Array<FreefallModelOption['group']> = [
      'opendesign',
      'byok',
      'local-builtin',
      'local-ollama',
    ];
    const map = new Map<FreefallModelOption['group'], { label: string; items: FreefallModelOption[] }>();
    for (const m of availableVisionModels) {
      const entry = map.get(m.group);
      if (entry) entry.items.push(m);
      else map.set(m.group, { label: m.groupLabel || '视觉模型', items: [m] });
    }
    return order
      .map((g) => (map.has(g) ? { group: g, ...map.get(g)! } : null))
      .filter((x): x is { group: FreefallModelOption['group']; label: string; items: FreefallModelOption[] } => Boolean(x));
  }, [availableVisionModels]);

  // Smooth drag-to-reposition for the OpenSkydive floating capsule (clamped inside viewport, persisted in localStorage).
  const handlePillPointerDown = useCallback((ev: React.PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return;
    const target = ev.target as HTMLElement | null;
    if (target?.closest('.otv-sk-pill-actions')) return;
    const root = hudRootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origCx = rect.left + rect.width / 2;
    const origY = rect.top;
    dragMovedRef.current = false;

    const onMove = (moveEv: PointerEvent) => {
      const dx = moveEv.clientX - startX;
      const dy = moveEv.clientY - startY;
      if (!dragMovedRef.current && Math.hypot(dx, dy) < 5) return;
      if (!dragMovedRef.current) {
        dragMovedRef.current = true;
        setIsDraggingPill(true);
      }
      const halfW = (root.offsetWidth || 260) / 2;
      const nextCx = Math.max(halfW + 12, Math.min(window.innerWidth - halfW - 12, Math.round(origCx + dx)));
      const nextY = Math.max(8, Math.min(window.innerHeight - 62, Math.round(origY + dy)));
      setPillPos({ x: nextCx, y: nextY });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (dragMovedRef.current) {
        setIsDraggingPill(false);
        const latest = hudRootRef.current?.getBoundingClientRect();
        if (latest) {
          const saved = { x: Math.round(latest.left + latest.width / 2), y: Math.round(latest.top) };
          try {
            window.localStorage.setItem('otv_openskydive_pos', JSON.stringify(saved));
          } catch {
            // Ignore storage errors.
          }
        }
        window.setTimeout(() => {
          dragMovedRef.current = false;
        }, 60);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, []);

  // Keep dragged pill within viewport bounds on window resize.
  useEffect(() => {
    const onResize = () => {
      setPillPos((prev) => {
        if (!prev) return null;
        const halfW = (hudRootRef.current?.offsetWidth || 260) / 2;
        return {
          x: Math.max(halfW + 12, Math.min(window.innerWidth - halfW - 12, prev.x)),
          y: Math.max(8, Math.min(window.innerHeight - 62, prev.y)),
        };
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Just-In-Time onboarding: never interrupt cold launch!
  // Auto-reopen Settings -> OpenSkydive when returning from a macOS Screen Recording "Restart to apply" relaunch.
  useEffect(() => {
    try {
      const target = window.localStorage.getItem('otv_relaunch_return');
      if (target === 'openskydive-settings' || target === 'permissions') {
        window.localStorage.removeItem('otv_relaunch_return');
        const timer = window.setTimeout(() => {
          useAppStore.getState().openSettings('openskydive');
        }, 450);
        return () => window.clearTimeout(timer);
      }
    } catch {
      // Ignore storage errors.
    }
    return undefined;
  }, []);

  const voiceEnergy = Math.min(1, Math.max(0, (Math.max(...levels) - 4) / 14));
  const needsModel = micNotice === 'model';
  const compactSubtitle =
    (needsModel && voiceCopy.setup) ||
    (micNotice === 'checking' && voiceCopy.checking) ||
    (micNotice === 'unreachable' && voiceCopy.unreachable) ||
    (micNotice === 'microphone' && voiceCopy.microphone) ||
    liveTranscript ||
    (phase === 'acting' || phase === 'waiting_eou'
      ? eouStatus
      : feed[0]?.role === 'assistant'
        ? feed[0].text
        : eouStatus || (isZh ? '按 ⌥Space 开始说话' : 'Press ⌥Space to speak'));

  const handleCollapsePill = useCallback(() => {
    setOpen(false);
    setPillCollapsed(true);
    writeOpenSkydivePrefs({ collapsed: true, hidden: false });
  }, []);

  const handleExpandPill = useCallback(() => {
    setPillCollapsed(false);
    setPillHidden(false);
    writeOpenSkydivePrefs({ collapsed: false, hidden: false });
  }, []);

  const isCompactOrb = pillCollapsed && !micOn && !open && !pendingConfirm && !dryRunPreview;
  // The idle orb sits over the export action on narrow screens. Keep active voice controls available.
  const isCompletelyHidden = (pillHidden || (exportOpen && pillCollapsed)) && !micOn && !open && !pendingConfirm && !dryRunPreview;

  // Default-docked compact orb: step aside when the bottom-right corner holds a control
  // (e.g. the Agent composer on the canvas page). A dragged position is left untouched.
  const [orbOffset, setOrbOffset] = useState<OrbOffset>({ dx: 0, dy: 0 });
  const orbOffsetRef = useRef<OrbOffset>(orbOffset);
  const autoPlaceOrb = isCompactOrb && !pillPos && !isCompletelyHidden;
  useEffect(() => {
    if (!autoPlaceOrb) {
      if (orbOffsetRef.current.dx || orbOffsetRef.current.dy) {
        orbOffsetRef.current = { dx: 0, dy: 0 };
        setOrbOffset(orbOffsetRef.current);
      }
      return;
    }
    let timer = 0;
    let settleTimer = 0;
    const place = () => {
      const root = hudRootRef.current;
      const orb = root?.querySelector('.otv-sk-mini-orb');
      if (!root || !orb) return;
      // The DOM currently shows the last committed offset; undo it (and the hover scale) to get the CSS dock.
      const prev = orbOffsetRef.current;
      const r = orb.getBoundingClientRect();
      const cx = r.left + r.width / 2 + prev.dx;
      const cy = r.top + r.height / 2 + prev.dy;
      const size = (orb as HTMLElement).offsetWidth || r.width;
      const base = { left: cx - size / 2, right: cx + size / 2, top: cy - size / 2, bottom: cy + size / 2 };
      const next = computeOrbOffset({ base, obstacles: collectOrbObstacles(root) });
      if (next.dx === prev.dx && next.dy === prev.dy) return;
      orbOffsetRef.current = next;
      setOrbOffset(next);
    };
    const schedule = () => {
      if (!timer) {
        timer = window.setTimeout(() => {
          timer = 0;
          place();
        }, 80);
      }
      window.clearTimeout(settleTimer);
      // Panels animate open/closed; check again once layout has settled.
      settleTimer = window.setTimeout(place, 450);
    };
    place();
    const observer = new MutationObserver((records) => {
      const root = hudRootRef.current;
      if (records.every((rec) => root?.contains(rec.target))) return;
      schedule();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-expanded', 'data-state'],
    });
    window.addEventListener('resize', schedule);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      window.clearTimeout(timer);
      window.clearTimeout(settleTimer);
    };
  }, [autoPlaceOrb, location.pathname]);

  return (
    <>
      {voiceCss && <LazyStyle id="voice-companion" css={voiceCss} />}
      <FreefallOverlay
        annotations={guideAnnotations}
        answer={guideAnswer}
        onClear={() => {
          setGuideAnnotations([]);
          setGuideAnswer(null);
        }}
      />

      {cursor.visible && (
        <div
          className={`otv-vc-cursor ${cursor.isOs ? 'is-os' : ''}`}
          style={{ transform: `translate3d(${Math.round(cursor.x)}px, ${Math.round(cursor.y)}px, 0)` }}
        >
          <span className="otv-vc-cursor-dot" />
          <span className="otv-vc-cursor-bubble">{cursor.label}</span>
        </div>
      )}

      {!isCompletelyHidden && (
      <div
        ref={hudRootRef}
        className={`otv-vc-root ${pillPos ? 'is-custom-pos' : ''}`}
        style={
          pillPos
            ? { left: pillPos.x, top: pillPos.y }
            : autoPlaceOrb && (orbOffset.dx || orbOffset.dy)
              ? { transform: `translate(${-orbOffset.dx}px, ${-orbOffset.dy}px)` }
              : undefined
        }
        data-orb-offset={autoPlaceOrb ? `${orbOffset.dx},${orbOffset.dy}` : undefined}
        data-testid="voice-companion-hud"
      >
        {isCompactOrb ? (
          <div
            className={`otv-sk-mini-orb ${orbClass} ${isDraggingPill ? 'is-dragging' : ''}`}
            onPointerDown={handlePillPointerDown}
            onClick={() => {
              if (dragMovedRef.current) return;
              handleExpandPill();
            }}
            onDoubleClick={() => {
              setPillPos(null);
              try {
                window.localStorage.removeItem('otv_openskydive_pos');
                window.localStorage.removeItem('otv_opendive_pos');
              } catch {
                // Ignore storage errors.
              }
            }}
            role="button"
            tabIndex={0}
            data-tip={isZh ? '点击展开 OpenSkydive · 按住可拖动 · ⌥Space 说话' : 'Click to expand OpenSkydive · Drag to move · ⌥Space to speak'}
            aria-label={isZh ? '展开 OpenSkydive' : 'Expand OpenSkydive'}
          >
            <span className={`otv-sk-orb ${orbClass}`} style={{ ['--otv-energy' as string]: '0' }}>
              <span className="otv-sk-orb-ambient" />
              <span className="otv-sk-orb-shell">
                <span className="otv-sk-orb-blob is-a" />
                <span className="otv-sk-orb-blob is-b" />
                <span className="otv-sk-orb-blob is-c" />
                <span className="otv-sk-orb-specular" />
                <span className="otv-sk-orb-caustic" />
              </span>
              <span className="otv-sk-orb-ring" />
            </span>
          </div>
        ) : (
        <>
        {/* Skydive-inspired Liquid-Glass floating capsule: draggable anywhere on screen, double-click to snap back to top center. */}
        <div
          className={`otv-sk-pill ${orbClass} ${micOn || phase === 'acting' ? 'is-active' : ''} ${isDraggingPill ? 'is-dragging' : ''}`}
          onPointerDown={handlePillPointerDown}
          onDoubleClick={() => {
            setPillPos(null);
            try {
              window.localStorage.removeItem('otv_openskydive_pos');
              window.localStorage.removeItem('otv_opendive_pos');
            } catch {
              // Ignore storage errors.
            }
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="otv-sk-pill-main"
            onClick={() => {
              if (dragMovedRef.current) return;
              if (needsModel) {
                setOpen(false);
                setMicNotice(null);
                useAppStore.getState().openSettings('openskydive');
                return;
              }
              setOpen((v) => !v);
            }}
            title={needsModel ? voiceCopy.setup : voiceCopy.expand}
          >
            <span
              className={`otv-sk-orb ${orbClass}`}
              style={{
                ['--otv-energy' as string]: micOn ? voiceEnergy.toFixed(2) : '0',
              }}
            >
              <span className="otv-sk-orb-ambient" />
              <span className="otv-sk-orb-shell">
                <span className="otv-sk-orb-blob is-a" />
                <span className="otv-sk-orb-blob is-b" />
                <span className="otv-sk-orb-blob is-c" />
                <span className="otv-sk-orb-specular" />
                <span className="otv-sk-orb-caustic" />
              </span>
              <span className="otv-sk-orb-ring" />
            </span>
            <span className="otv-sk-meta" role={needsModel ? 'status' : undefined}>
              <span className="otv-sk-meta-top">
                <span className="otv-sk-phase">{needsModel ? voiceCopy.model : phase === 'idle' ? 'OpenSkydive' : phaseLabel}</span>
                {micOn && <span className="otv-sk-sensor is-mic" title={isZh ? '麦克风收音中' : 'Microphone active'} />}
                {controlMode === 'dexter' && screenReady && (
                  <span className="otv-sk-sensor is-screen" title={isZh ? '实时看屏已开启' : 'Live screen view active'} />
                )}
                {controlMode === 'dexter' && freefallMode !== 'drive' && (
                  <span className="otv-sk-mode-dot">
                    {freefallMode === 'guide' ? (isZh ? '指路' : 'Guide') : (isZh ? '预演' : 'Dry-run')}
                  </span>
                )}
              </span>
              <span className="otv-sk-sub" title={compactSubtitle}>
                {compactSubtitle}
              </span>
            </span>
          </Button>

          <div className="otv-sk-pill-actions">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={`otv-sk-circle-btn otv-tip-below ${micActive ? 'is-stop' : 'is-mic'}`}
              onClick={() => (micActive ? stopMic() : void startMic())}
              data-tip={
                micActive
                  ? isZh
                    ? '停止收音 · 双击 Esc 急停'
                    : 'Stop listening · Double-Esc emergency stop'
                  : isZh
                    ? '开始语音对话 · ⌥Space'
                    : 'Start voice control · ⌥Space'
              }
              aria-label={micActive ? (isZh ? '停止收音' : 'Stop listening') : (isZh ? '开始语音对话' : 'Start voice control')}
            >
              {micActive ? (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="5" y="5" width="14" height="14" rx="3" />
                </svg>
              ) : (
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="9" y="2" width="6" height="12" rx="3" />
                  <path d="M5 10a7 7 0 0 0 14 0" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                </svg>
              )}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className={`otv-sk-circle-btn otv-tip-below otv-tip-right ${open ? 'is-open' : ''}`}
              onClick={() => setOpen((v) => !v)}
              data-tip={
                open
                  ? isZh
                    ? '收起控制面板'
                    : 'Collapse panel'
                  : isZh
                    ? '模式切换、模型与文字输入'
                    : 'Modes, vision models & text input'
              }
              aria-label={isZh ? '更多设置' : 'More controls'}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="6" cy="12" r="1.8" />
                <circle cx="12" cy="12" r="1.8" />
                <circle cx="18" cy="12" r="1.8" />
              </svg>
            </Button>
          </div>
        </div>

        {/* Safety Gate inline confirmation pill */}
        {pendingConfirm && (
          <div className="otv-ff-action-pill is-warn">
            <span>
              {isZh ? '安全确认' : 'Confirm action'} · {pendingConfirm.cmd.riskReason || pendingConfirm.cmd.raw}
            </span>
            <div className="otv-ff-pill-btns">
              <Button
                type="button"
                variant="primary"
                size="xs"
                className="otv-sk-primary-btn"
                onClick={() => {
                  const fn = pendingConfirm.resolve;
                  setPendingConfirm(null);
                  fn(true);
                }}
              >
                {isZh ? '允许' : 'Allow'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="otv-sk-ghost-btn"
                onClick={() => {
                  const fn = pendingConfirm.resolve;
                  setPendingConfirm(null);
                  fn(false);
                }}
              >
                {isZh ? '拒绝' : 'Deny'}
              </Button>
            </div>
          </div>
        )}

        {/* Dry-run preview confirmation pill */}
        {dryRunPreview && !pendingConfirm && (
          <div className="otv-ff-action-pill is-dry">
            <span>
              {isZh
                ? `预演计划 (${dryRunPreview.commands.length} 步)：`
                : `Dry-run plan (${dryRunPreview.commands.length} steps): `}
              {dryRunPreview.commands.map((c) => c.label || c.raw).slice(0, 3).join(' → ')}
            </span>
            <div className="otv-ff-pill-btns">
              <Button type="button" variant="primary" size="xs" className="otv-sk-primary-btn" onClick={() => void runDryRunPreviewNow()}>
                {isZh ? '确认执行' : 'Run Plan'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="otv-sk-ghost-btn"
                onClick={() => {
                  setDryRunPreview(null);
                  setGuideAnnotations([]);
                }}
              >
                {isZh ? '取消' : 'Cancel'}
              </Button>
            </div>
          </div>
        )}

        {open && (
          <div className="otv-sk-drawer">
            <div className="otv-sk-drawer-top">
              <div className="otv-sk-drawer-seg">
                {(['drive', 'guide', 'dry-run'] as FreefallMode[]).map((m) => (
                  <Button
                    key={m}
                    type="button"
                    variant="ghost"
                    size="xs"
                    className={`otv-sk-seg-btn otv-tip-below ${m === 'drive' ? 'otv-tip-left' : ''} ${freefallMode === m ? 'is-on' : ''}`}
                    onClick={() => handleSelectMode(m)}
                    data-tip={
                      m === 'drive'
                        ? isZh
                          ? '说完直接看屏操作，动鼠标或按 Esc 随时暂停'
                          : 'Act directly on screen; touch mouse or press Esc to pause anytime'
                        : m === 'guide'
                          ? isZh
                            ? '绝不点击按钮，只在屏幕上画框标步骤教你'
                            : 'Read-only mode: draws visual boxes and steps without clicking'
                          : isZh
                            ? '先在屏幕框出计划点击的目标，等你确认再执行'
                            : 'Highlights planned clicks on screen and waits for confirmation'
                    }
                  >
                    {m === 'drive'
                      ? isZh
                        ? '自动执行'
                        : 'Drive'
                      : m === 'guide'
                        ? isZh
                          ? '仅指引'
                          : 'Guide'
                        : isZh
                          ? '预演'
                          : 'Dry-run'}
                  </Button>
                ))}
              </div>
              <div className="otv-sk-drawer-top-btns">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="otv-sk-ghost-btn otv-sk-inline-btn otv-tip-below"
                  data-tip={isZh ? '收起为迷你圆球（不挡画布，点击或按 ⌥Space 随时展开）' : 'Collapse into a compact orb (click or press ⌥Space to expand)'}
                  aria-label={isZh ? '收起 OpenSkydive' : 'Collapse OpenSkydive'}
                  onClick={handleCollapsePill}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="4 14 10 14 10 20" />
                    <polyline points="20 10 14 10 14 4" />
                    <line x1="14" y1="10" x2="21" y2="3" />
                    <line x1="3" y1="21" x2="10" y2="14" />
                  </svg>
                  <span>{isZh ? '收起' : 'Hide'}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="otv-sk-ghost-btn otv-sk-inline-btn otv-tip-below otv-tip-right"
                  data-tip={
                    isZh
                      ? '打开总设置 → OpenSkydive，统一管理视觉模型、系统权限与本地模型库'
                      : 'Open Settings -> OpenSkydive for permissions, vision models & local weights'
                  }
                  aria-label={isZh ? 'OpenSkydive 设置' : 'OpenSkydive Settings'}
                  onClick={() => {
                    setOpen(false);
                    useAppStore.getState().openSettings('openskydive');
                  }}
                >
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                  </svg>
                  <span>{isZh ? '设置' : 'Settings'}</span>
                </Button>
              </div>
            </div>

            <div className="otv-sk-controls">
              <div className="otv-sk-ctrl-row">
                <span className="otv-sk-ctrl-label">{isZh ? '看屏操控' : 'Screen'}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className={`otv-sk-toggle otv-tip-below otv-tip-left ${controlMode === 'dexter' ? 'is-on' : ''}`}
                  data-tip={
                    isZh
                      ? '开启后实时看屏并结合本地指针精准点击，关闭则走快捷直控'
                      : 'Enables live vision + local pointer control; off uses fast canvas shortcuts'
                  }
                  onClick={() => void toggleControlMode()}
                >
                  <span className="otv-sk-toggle-dot" />
                  <span>{controlMode === 'dexter' ? (isZh ? '已开启' : 'On') : (isZh ? '未开启' : 'Off')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="otv-sk-ghost-btn otv-tip-below"
                  onClick={handleToggleTts}
                  data-tip={
                    ttsOn
                      ? isZh
                        ? '当前已开启语音播报，点击静音'
                        : 'Spoken feedback enabled; click to mute'
                      : isZh
                        ? '点击开启简短语音播报'
                        : 'Click to enable brief spoken confirmations'
                  }
                >
                  {ttsOn ? (isZh ? '语音播报开' : 'Voice On') : (isZh ? '静音' : 'Muted')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="otv-sk-ghost-btn otv-tip-below otv-tip-right"
                  onClick={toggleSttEngine}
                  data-tip={
                    sttEngine === 'stream'
                      ? isZh
                        ? '当前：本机流式识别，边说边出字、响应最快（推荐）。点击切至本地整句'
                        : 'Local streaming ASR (lowest latency). Click to switch to utterance ASR'
                      : sttEngine === 'local'
                        ? isZh
                          ? '当前：本机整句识别，说完后转写，中英混说与标点更准。点击切至浏览器'
                          : 'Local utterance ASR (higher accuracy). Click to switch to Browser ASR'
                        : isZh
                          ? '当前：浏览器自带识别，不占本机算力但需联网。点击切回流式语音'
                          : 'Browser Web Speech API (requires internet). Click for local streaming ASR'
                  }
                >
                  {sttEngine === 'stream'
                    ? isZh
                      ? '流式语音'
                      : 'Stream'
                    : sttEngine === 'local'
                      ? isZh
                        ? '本地语音'
                        : 'Local'
                      : isZh
                        ? '浏览器'
                        : 'Browser'}
                </Button>
              </div>

              <div className="otv-sk-ctrl-row">
                <span className="otv-sk-ctrl-label">{isZh ? '视觉模型' : 'Vision'}</span>
                <select
                  className="otv-ff-select"
                  value={visionModelSpec}
                  onChange={(e) => handleSelectVisionModel(e.target.value)}
                >
                  {groupedVisionModels.map((g) => (
                    <optgroup key={g.group} label={g.label}>
                      {g.items.map((m) => (
                        <option key={m.spec} value={m.spec} disabled={!m.available}>
                          {m.label}
                          {!m.available
                            ? isZh
                              ? ' (未就绪)'
                              : ' (Unavailable)'
                            : m.running
                              ? isZh
                                ? ' · 运行中'
                                : ' · Running'
                              : ''}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="otv-sk-ghost-btn otv-tip-below otv-tip-right"
                  data-tip={
                    isZh
                      ? '前往总设置配置 OpenDesign 账号或自定义 API Key 供应商'
                      : 'Configure OpenDesign account or custom BYOK API keys in Settings'
                  }
                  onClick={() => {
                    setOpen(false);
                    useAppStore.getState().openSettings('providers');
                  }}
                >
                  {isZh ? '供应商' : 'Providers'}
                </Button>
              </div>
              {(visionModelSpec.startsWith('local:') || visionModelSpec.startsWith('ollama:')) && (
                <div className="otv-sk-ctrl-row">
                  <span className="otv-sk-ctrl-label">{isZh ? '本地地址' : 'Endpoint'}</span>
                  <input
                    className="otv-vc-input"
                    value={customLocalUrl}
                    onChange={(e) => handleChangeLocalUrl(e.target.value)}
                    placeholder="http://127.0.0.1:11434/v1/chat/completions"
                  />
                </div>
              )}
            </div>

            {feed.length > 0 && (
              <div className="otv-vc-log">
                {feed.map((item) => (
                  <div key={item.id} className={`otv-vc-item ${item.role === 'user' ? 'is-user' : ''}`}>
                    <div>{item.text}</div>
                    {item.actions && item.actions.length > 0 && (
                      <div className="otv-vc-item-meta">
                        {item.actions.map((a, idx) => (
                          <span
                            key={idx}
                            className={`otv-vc-action-tag ${a.type.startsWith('os.') ? 'is-os' : ''}`}
                          >
                            {a.type.startsWith('os.') ? '💻 ' : '⚡ '}
                            {a.label || a.type}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {feed.length === 0 && (
              <div className="otv-vc-chips">
                {demoChips.map((chip) => (
                  <Button
                    key={chip}
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="otv-vc-chip"
                    onClick={() => {
                      setLiveTranscript(chip);
                      void submitTurn(chip, true);
                    }}
                  >
                    {chip}
                  </Button>
                ))}
              </div>
            )}

            <form
              className="otv-vc-input-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (!textInput.trim()) return;
                const val = textInput.trim();
                setTextInput('');
                setLiveTranscript(val);
                void submitTurn(val, true);
              }}
            >
              <input
                className="otv-vc-input"
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder={isZh ? '也可直接输入口令测试...' : 'Type a command to test...'}
              />
              <Button type="submit" variant="primary" size="xs" className="otv-vc-icon-btn is-active">
                {isZh ? '发送' : 'Send'}
              </Button>
            </form>
          </div>
        )}
        </>
        )}
      </div>
      )}
    </>
  );
}
