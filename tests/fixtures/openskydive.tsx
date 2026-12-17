import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { bindHost, createStandaloneHost } from '@/host';
import { initializeStore, useAppStore } from '@/store/useAppStore';
import { VoiceCompanion } from '@/components/voice/VoiceCompanion';
import { OpenSkydiveSettingsSection } from '@/components/settings/OpenSkydiveSettingsSection';
import { writeOpenSkydivePrefs } from '@/components/voice/openSkydivePrefs';

initializeStore({ get: () => null, set() {} });
const stops: string[][] = [];
useAppStore.setState({
  locale: 'en-US',
  openSettings: section => { document.body.dataset.settings = section; },
  activeProjectId: 'project',
  activeSessionId: { project: 'session' },
  stopAgentSession: async (project, session) => { stops.push([project, session]); },
});
writeOpenSkydivePrefs({ sttEngine: 'browser' });
Object.assign(window, { SpeechRecognition: class { start() {} stop() {} } });
navigator.mediaDevices.getUserMedia = async () => { throw new Error('No microphone in this fixture'); };

const statusRequests: (AbortSignal | null | undefined)[] = [];
window.fetch = async (input, init) => {
  if (String(input).startsWith('/api/voice-companion/status')) {
    statusRequests.push(init?.signal);
    return Response.json({ visionModels: [], defaultVisionModel: 'fixture-model' });
  }
  return Response.json({});
};
const root = createRoot(document.querySelector('main')!);
function render(settings = false) {
  flushSync(() => root.render(
    <MemoryRouter>
      <VoiceCompanion />
      {settings && <OpenSkydiveSettingsSection />}
    </MemoryRouter>,
  ));
}
function setPlatform(platform: string) {
  bindHost(createStandaloneHost({ navigator: { platform, userAgent: 'Fixture' } }));
}
render();
Object.assign(window, { stops, statusRequests, render, setPlatform, writeOpenSkydivePrefs });
