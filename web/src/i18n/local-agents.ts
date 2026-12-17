import type { LocalAgentProbeState } from '../../../shared/types.ts';

export interface LocalAgentProbeCopy {
  checking: string;
  cancelled: string;
  failed: string;
  cancel: string;
  retryCheck: string;
  recheck: string;
  rescanInstalled: string;
  rescanTooltip: string;
  lastCheckFailed: string;
  signInTitle: string;
  signInHint: string;
  statusLabel: Record<LocalAgentProbeState | 'not_installed', string>;
  authStatusLabel: Record<LocalAgentProbeState | 'not_installed', string>;
  toastAuthRequired: (label: string) => string;
  toastFailed: (label: string) => string;
  toastNotInstalled: (label: string) => string;
  toastInspected: (label: string, count: number) => string;
  toastRescanned: string;
}

const COPY: Record<'zh-CN' | 'en-US', LocalAgentProbeCopy> = {
  'zh-CN': {
    checking: '检测中…',
    cancelled: '已取消检测，可随时手动重试。',
    failed: '检查 Agent 失败',
    cancel: '取消',
    retryCheck: '手动重试',
    recheck: '重新检测',
    rescanInstalled: '扫描安装',
    rescanTooltip: '重新扫描安装情况',
    lastCheckFailed: '上次检测失败，已停止自动重试。',
    signInTitle: '2 · 登录态',
    signInHint: '在 Agent 自己的终端或客户端完成登录。OpenDesign TV 不会复制或保存你的登录凭据。',
    statusLabel: {
      ready: '已就绪',
      unchecked: '已安装 · 未检测',
      auth_required: '需要登录',
      failed: '检测失败',
      not_installed: '未安装',
    },
    authStatusLabel: {
      ready: '已登录',
      unchecked: '未检测',
      auth_required: '需要登录',
      failed: '检测失败',
      not_installed: '由 Agent 自行管理登录',
    },
    toastAuthRequired: (label) => `${label} 需要先登录，完成后可手动重新检测`,
    toastFailed: (label) => `${label} 检测失败，请手动重试`,
    toastNotInstalled: (label) => `未在本机检测到 ${label}`,
    toastInspected: (label, count) => `已检测 ${label}（识别 ${count} 个模型）`,
    toastRescanned: '已刷新本机 Agent 安装情况',
  },
  'en-US': {
    checking: 'Checking…',
    cancelled: 'Agent check was cancelled. Retry manually when ready.',
    failed: 'Failed to inspect Agent',
    cancel: 'Cancel',
    retryCheck: 'Retry check',
    recheck: 'Check again',
    rescanInstalled: 'Rescan installed',
    rescanTooltip: 'Rescan installed Agents',
    lastCheckFailed: 'Last check failed. Automatic retries are paused.',
    signInTitle: '2 · Sign in',
    signInHint: "Sign in inside the Agent's own terminal. OpenDesign TV never copies your login credentials.",
    statusLabel: {
      ready: 'Ready',
      unchecked: 'Installed · Not checked',
      auth_required: 'Sign-in required',
      failed: 'Check failed',
      not_installed: 'Not installed',
    },
    authStatusLabel: {
      ready: 'Signed in',
      unchecked: 'Not checked',
      auth_required: 'Sign-in required',
      failed: 'Check failed',
      not_installed: 'Sign-in managed by Agent',
    },
    toastAuthRequired: (label) => `${label} requires sign-in. Retry manually after signing in.`,
    toastFailed: (label) => `Failed to inspect ${label}. Retry manually.`,
    toastNotInstalled: (label) => `${label} is not installed`,
    toastInspected: (label, count) => `Inspected ${label} (${count} models)`,
    toastRescanned: 'Local Agent installation list refreshed',
  },
};

export function getLocalAgentProbeCopy(locale: string): LocalAgentProbeCopy {
  return locale === 'zh-CN' ? COPY['zh-CN'] : COPY['en-US'];
}
