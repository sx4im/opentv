import { en } from './en';
import { zh } from './zh';
import type { Locale } from './locale';
export type { Locale } from './locale';
export type TranslationDict = typeof zh;

const ja = { ...en,
  voiceCompanion: {
    expand: 'クリックで展開 · ドラッグで移動 · ダブルクリックで位置をリセット',
    model: '音声認識モデルが必要です',
    setup: '設定でダウンロード・設定 →',
    checking: '音声認識を確認中…',
    microphone: 'マイクのアクセス権を確認',
    unreachable: '確認できません。再試行してください',
  },
  app: { ...en.app,
  cloudBalanceLabel: 'クラウド残高', apiBalanceLabel: 'API 残高',
  home: 'ホーム', projects: 'プロジェクト', assets: '素材', plugins: 'プラグイン',
  community: 'コミュニティ', academy: 'アカデミー', featured: 'おすすめ', challenge: 'クリエイターチャレンジ',
  language: '言語', feedback: 'フィードバック', settings: '設定', signIn: 'OpenDesign でログイン',
  signOut: 'ログアウト', byokMode: 'ローカル API キー', help: 'ヘルプ', shortcuts: 'ショートカット',
  darkMode: 'ダークモード', lightMode: 'ライトモード', newProject: '新規プロジェクト', projectSwitcher: 'プロジェクトを切り替える',
} };
const ko = { ...en,
  voiceCompanion: {
    expand: '클릭하여 펼치기 · 드래그하여 이동 · 두 번 클릭하여 위치 재설정',
    model: '음성 인식 모델 필요',
    setup: '설정에서 다운로드 또는 구성 →',
    checking: '음성 인식 확인 중…',
    microphone: '마이크 권한을 확인하세요',
    unreachable: '확인 실패. 다시 시도하세요.',
  },
  app: { ...en.app,
  cloudBalanceLabel: '클라우드 잔액', apiBalanceLabel: 'API 잔액',
  home: '홈', projects: '프로젝트', assets: '에셋', plugins: '플러그인',
  community: '커뮤니티', academy: '아카데미', featured: '추천', challenge: '크리에이터 챌린지',
  language: '언어', feedback: '피드백', settings: '설정', signIn: 'OpenDesign으로 로그인',
  signOut: '로그아웃', byokMode: '로컬 API 키', help: '도움말', shortcuts: '단축키',
  darkMode: '다크 모드', lightMode: '라이트 모드', newProject: '새 프로젝트', projectSwitcher: '프로젝트 전환',
} };
const dictionaries = { 'zh-CN': zh, 'en-US': en, 'ja-JP': ja, 'ko-KR': ko };
export function getTranslations(locale: Locale): TranslationDict {
  return dictionaries[locale] as unknown as TranslationDict;
}
export { zh, en };
