import { ToggleTile } from './ToggleTile';
import { McpSetup } from './McpSetup';
import { CaptureControls, CapturePanel, useCaptureStatus } from './CapturePanel';
import React, { useState, useEffect, useRef } from 'react';
import { useTheme } from '../context/ThemeContext';
import { hexToHsl, accentColorAtHue, normalizeAccentColor, ACCENT_HUE_GRADIENT } from '../utils/colorUtils';
import { storageService } from '../services/StorageService';
import { ActivityInsights } from './ActivityInsights';
import { buildTranscriptionExport } from '../services/transcriptionExport';
import { DEFAULT_GLASS_HOTKEY, DEFAULT_RECORDING_HOTKEY, normalizeRecordingHotkey, recordingHotkeyLabel, recordingHotkeyParts } from '../../../shared/recordingHotkey';
import type {
  AsrModelId,
  DictationLatency,
  MicrophoneInputState,
  PhraseReplacementRule,
} from '../../../shared/electron-api';
import type { AppShortcutState } from '../../../shared/appShortcut';
import { AppShortcutPicker } from './AppShortcutPicker';
import '../styles/glass.css';
import '../styles/settings.css';

interface SettingsProps {
  children: React.ReactNode;
  sidebarFooter?: React.ReactNode;
}

const SettingsGroup = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="settings-group" aria-label={title}>
    <h2>{title}</h2>
    <div className="settings-grid">{children}</div>
  </section>
);

const SETTINGS_SECTIONS = [
  { id: 'home', label: 'Home' },
  { id: 'capture', label: 'Capture' },
  { id: 'activity', label: 'Activity' },
  { id: 'general', label: 'General' },
  { id: 'writing', label: 'Writing' },
  { id: 'snippets', label: 'Snippets' },
] as const;

type SettingsSection = typeof SETTINGS_SECTIONS[number]['id'];

const ACCENT_PRESETS = [
  { name: 'Red', hue: 0 },
  { name: 'Orange', hue: 30 },
  { name: 'Yellow', hue: 60 },
  { name: 'Green', hue: 120 },
  { name: 'Cyan', hue: 180 },
  { name: 'Blue', hue: 240 },
  { name: 'Purple', hue: 270 },
  { name: 'Pink', hue: 300 },
].map(preset => ({ ...preset, color: accentColorAtHue(preset.hue) }));

const SectionIcon = ({ section }: { section: SettingsSection }) => {
  const paths: Record<SettingsSection, React.ReactNode> = {
    home: <><path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z" /></>,
    capture: <path d="M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4" />,
    activity: <><path d="M4 19V9m5 10V5m5 14v-7m5 7V3" /></>,
    writing: <><path d="m16 3 5 5-12 12-6 1 1-6L16 3ZM13 6l5 5" /></>,
    snippets: <><rect x="7" y="7" width="14" height="14" rx="3" /><path d="M17 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2M11 12h6m-6 4h4" /></>,
    general: <><path d="M4 6h16M4 12h16M4 18h16" /><circle cx="8" cy="6" r="2" fill="currentColor" stroke="none" /><circle cx="16" cy="12" r="2" fill="currentColor" stroke="none" /><circle cx="10" cy="18" r="2" fill="currentColor" stroke="none" /></>,
  };
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[section]}</svg>;
};

function toLocalDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  const localTime = new Date(timestamp - date.getTimezoneOffset() * 60_000);
  return localTime.toISOString().slice(0, 16);
}

export const Settings: React.FC<SettingsProps> = ({ children, sidebarFooter }) => {
  const { primary, setPrimary } = useTheme();
  const [speechModel, setSpeechModel] = useState<AsrModelId>('whisper-base.en-q5_1');
  const [speechModelSaving, setSpeechModelSaving] = useState(false);
  const [speechModelError, setSpeechModelError] = useState<string | null>(null);
  const [latestLatency, setLatestLatency] = useState<DictationLatency | null>(null);
  const [handsFreeMode, setHandsFreeMode] = useState(false);
  const [sayEnterToPressEnter, setSayEnterToPressEnter] = useState(false);
  const [sendImmediately, setSendImmediately] = useState<boolean | null>(null);
  const [dictationSettingError, setDictationSettingError] = useState<string | null>(null);
  const [dictationSettingBusy, setDictationSettingBusy] = useState(false);
  const [startAtLogin, setStartAtLogin] = useState(false);
  const [recordingHotkey, setRecordingHotkey] = useState(DEFAULT_RECORDING_HOTKEY);
  const [hotkeyLoaded, setHotkeyLoaded] = useState(false);
  const [hotkeySaving, setHotkeySaving] = useState(false);
  const [hotkeyError, setHotkeyError] = useState<string | null>(null);
  const [lockHotkey, setLockHotkey] = useState('function+controlleft');
  const [glassHotkey, setGlassHotkey] = useState(DEFAULT_GLASS_HOTKEY);
  const [captureTarget, setCaptureTarget] = useState<'hotkey' | 'lockHotkey' | 'glassHotkey' | null>(null);
  const captureTargetRef = useRef<'hotkey' | 'lockHotkey' | 'glassHotkey' | null>(null);
  const [captureKeys, setCaptureKeys] = useState<string[]>([]);
  const [captureStarting, setCaptureStarting] = useState(false);
  const [microphoneState, setMicrophoneState] = useState<MicrophoneInputState | null>(null);
  const [microphoneSelecting, setMicrophoneSelecting] = useState(false);
  const [microphoneError, setMicrophoneError] = useState<string | null>(null);
  const [saveAudio, setSaveAudio] = useState(false);
  const [dictationSounds, setDictationSounds] = useState(true);
  const [appShortcut, setAppShortcut] = useState<AppShortcutState | null>(null);
  const [appShortcutError, setAppShortcutError] = useState<string | null>(null);
  const [appShortcutBusy, setAppShortcutBusy] = useState(false);
  const appShortcutChanging = useRef(false);
  const appShortcutRequest = useRef(0);
  useEffect(() => {
    if (window.electronAPI.platform !== 'darwin') return;
    let disposed = false;
    const refresh = () => {
      if (appShortcutChanging.current) return;
      const request = ++appShortcutRequest.current;
      void window.electronAPI.appShortcut.getStatus().then(value => {
        if (!disposed && request === appShortcutRequest.current) {
          setAppShortcut(value);
          setAppShortcutError(null);
        }
      }).catch(error => {
        if (!disposed && request === appShortcutRequest.current) setAppShortcutError(String(error.message || error));
      });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { disposed = true; window.removeEventListener('focus', refresh); };
  }, []);
  const selectAppShortcut = async (id: string | null) => {
    appShortcutChanging.current = true;
    ++appShortcutRequest.current;
    setAppShortcutBusy(true);
    setAppShortcutError(null);
    try { setAppShortcut(await window.electronAPI.appShortcut.select(id)); }
    catch (error) { setAppShortcutError(error instanceof Error ? error.message : String(error)); }
    finally { appShortcutChanging.current = false; setAppShortcutBusy(false); }
  };
  const [experimentalEmailFormatting, setExperimentalEmailFormatting] = useState(false);
  const [groqKeySaved, setGroqKeySaved] = useState(false);
  const [groqKeyDraft, setGroqKeyDraft] = useState('');
  const [groqCleanupEnabled, setGroqCleanupEnabled] = useState(false);
  const [groqBusy, setGroqBusy] = useState(false);
  const [groqError, setGroqError] = useState<string | null>(null);
  const [vocabWords, setVocabWords] = useState<string[]>([]);
  const [isAddingVocabWord, setIsAddingVocabWord] = useState(false);
  const [vocabWordDraft, setVocabWordDraft] = useState('');
  const vocabInputRef = useRef<HTMLInputElement>(null);
  const [phraseReplacementRules, setPhraseReplacementRules] = useState<PhraseReplacementRule[]>([]);
  const [snippetDraft, setSnippetDraft] = useState<PhraseReplacementRule | null>(null);
  const [snippetBusy, setSnippetBusy] = useState(false);
  const [snippetError, setSnippetError] = useState<string | null>(null);
  const snippetInputRef = useRef<HTMLInputElement>(null);
  const snippetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [colorBarHue, setColorBarHue] = useState(0);
  const [accentHexDraft, setAccentHexDraft] = useState(primary.toUpperCase());
  const [exportOpen, setExportOpen] = useState(false);
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const capture = useCaptureStatus();
  const [activeSection, setActiveSection] = useState<SettingsSection>('home');

  useEffect(() => window.electronAPI.onOpenSettings(() => {
    setActiveSection('general');
    pageRef.current?.focus();
  }), []);

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [activeSection]);

  useEffect(() => {
    pageRef.current?.focus();
  }, []);

  const handlePageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (captureTargetRef.current) {
        void window.electronAPI.interface.endHotkeyCapture();
        captureTargetRef.current = null;
        setCaptureTarget(null);
      }
    }
  };

  useEffect(() => {
    window.electronAPI.interface.getSettings().then((settings) => {
      setSpeechModel(settings.asrModel);
      setRecordingHotkey(settings.hotkey ?? DEFAULT_RECORDING_HOTKEY);
      setLockHotkey(settings.lockHotkey ?? 'function+controlleft');
      setGlassHotkey(settings.glassHotkey ?? DEFAULT_GLASS_HOTKEY);
      setHotkeyLoaded(true);
      setSayEnterToPressEnter(settings.sayEnterToPressEnter ?? false);
      setSendImmediately(settings.sendImmediately);
      setHandsFreeMode(settings.handsFreeMode ?? false);
      setStartAtLogin(settings.startAtLogin);
      setSaveAudio(settings.saveAudio ?? false);
      setDictationSounds(settings.dictationSounds ?? true);
      setExperimentalEmailFormatting(settings.experimentalEmailFormatting ?? false);
      setGroqKeySaved(settings.groqKeySaved);
      setGroqCleanupEnabled(settings.groqCleanupEnabled);
      setVocabWords(Array.isArray(settings.vocabWords) ? settings.vocabWords : []);
      setPhraseReplacementRules(
        Array.isArray(settings.phraseReplacements) ? settings.phraseReplacements : []
      );
    }).catch(() => setHotkeyError('Could not load recording shortcuts. Reopen Settings to try again.'));
  }, []);

  useEffect(() => window.electronAPI.onDictationLatency(setLatestLatency), []);

  useEffect(() => window.electronAPI.interface.onDictationSettingsChanged(settings => {
    setHandsFreeMode(settings.handsFreeMode);
    setSendImmediately(settings.sendImmediately);
    setSayEnterToPressEnter(settings.sayEnterToPressEnter);
    setExperimentalEmailFormatting(settings.experimentalEmailFormatting);
  }), []);

  const changeDictationSetting = async (save: (enabled: boolean) => Promise<boolean>, enabled: boolean) => {
    setDictationSettingBusy(true);
    setDictationSettingError(null);
    try { await save(enabled); }
    catch (error) {
      setDictationSettingError((error instanceof Error ? error.message : 'Could not change dictation setting.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally { setDictationSettingBusy(false); }
  };

  const changeSpeechModel = async (model: 'whisper-base.en-q5_1' | 'nemotron-streaming') => {
    setSpeechModelSaving(true);
    setSpeechModelError(null);
    try {
      await window.electronAPI.interface.setWindowsSpeechModel(model);
      setSpeechModel(model);
      setLatestLatency(null);
    } catch (error) {
      setSpeechModelError((error instanceof Error ? error.message : 'Could not change model.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setSpeechModelSaving(false);
    }
  };

  const changeRecordingHotkey = async (next: string, kind: 'hotkey' | 'lockHotkey' | 'glassHotkey' = 'hotkey') => {
    if (hotkeySaving) return;
    setHotkeySaving(true);
    setHotkeyError(null);
    try {
      const saved = kind === 'hotkey'
        ? await window.electronAPI.interface.setRecordingHotkey(next)
        : kind === 'lockHotkey' ? await window.electronAPI.interface.setRecordingLockHotkey(next)
        : await window.electronAPI.interface.setGlassHotkey(next);
      if (kind === 'hotkey') setRecordingHotkey(saved);
      else if (kind === 'lockHotkey') setLockHotkey(saved);
      else setGlassHotkey(saved);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not change the recording key. Please try again.';
      setHotkeyError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setHotkeySaving(false);
    }
  };

  const beginShortcutCapture = async (kind: 'hotkey' | 'lockHotkey' | 'glassHotkey') => {
    captureTargetRef.current = kind;
    setCaptureTarget(kind);
    setCaptureKeys([]);
    setHotkeyError(null);
    setCaptureStarting(true);
    try { await window.electronAPI.interface.beginHotkeyCapture(); }
    catch (error) {
      captureTargetRef.current = null;
      setCaptureTarget(null);
      setHotkeyError((error instanceof Error ? error.message : 'Could not record a shortcut.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally { setCaptureStarting(false); }
  };

  useEffect(() => {
    const unsubscribe = window.electronAPI.interface.onHotkeyCapture(capture => {
      const kind = captureTargetRef.current;
      if (!kind) return;
      if (capture.error) { setHotkeyError(capture.error); return; }
      setCaptureKeys(capture.keys);
      if (capture.cancelled || capture.complete) {
        captureTargetRef.current = null;
        setCaptureTarget(null);
        if (capture.complete) {
          const shortcut = normalizeRecordingHotkey(capture.keys.join('+'));
          if (shortcut) void changeRecordingHotkey(shortcut, kind);
        }
      }
    });
    return () => { unsubscribe(); void window.electronAPI.interface.endHotkeyCapture(); };
  }, []);

  useEffect(() => {
    if (activeSection !== 'general' && captureTargetRef.current) {
      captureTargetRef.current = null;
      setCaptureTarget(null);
      void window.electronAPI.interface.endHotkeyCapture();
    }
  }, [activeSection]);


  useEffect(() => {
    let mounted = true;
    void window.electronAPI.microphone.getState().then((state) => {
      if (mounted) setMicrophoneState(state);
    }).catch((error) => {
      console.error('[Settings] Failed to load microphone inputs:', error);
      if (mounted) setMicrophoneError('Could not load microphone inputs.');
    });
    const unsubscribe = window.electronAPI.microphone.onStateChanged((state) => {
      if (mounted) setMicrophoneState(state);
    });
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);


  useEffect(() => {
    if (isAddingVocabWord) {
      // Focus after render
      setTimeout(() => vocabInputRef.current?.focus(), 0);
    }
  }, [isAddingVocabWord]);

  const normalizeVocabWord = (w: string): string => w.trim();

  const persistVocabWords = async (next: string[]) => {
    setVocabWords(next);
    await window.electronAPI.interface.setVocabWords(next);
  };

  useEffect(() => {
    if (snippetDraft) snippetInputRef.current?.focus();
    else snippetTriggerRef.current?.focus();
  }, [snippetDraft?.id]);

  const persistPhraseRulesToDisk = async (next: PhraseReplacementRule[]) => {
    setSnippetBusy(true);
    setSnippetError(null);
    try {
      const saved = await window.electronAPI.interface.setPhraseReplacements(next);
      if (!saved) throw new Error('Snippet changes were not saved.');
      setPhraseReplacementRules(next);
      return true;
    } catch {
      setSnippetError('Could not save snippets. Please try again.');
      return false;
    } finally {
      setSnippetBusy(false);
    }
  };

  const addPhraseRule = (trigger: HTMLButtonElement) => {
    const id =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `pr_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    snippetTriggerRef.current = trigger;
    setSnippetError(null);
    setSnippetDraft({ id, find: '', replace: '', enabled: true });
  };

  const removePhraseRule = async (id: string) => {
    const next = phraseReplacementRules.filter((r) => r.id !== id);
    if (await persistPhraseRulesToDisk(next)) {
      if (snippetDraft?.id === id) setSnippetDraft(null);
    }
  };

  const editPhraseRule = (rule: PhraseReplacementRule, trigger: HTMLButtonElement) => {
    if (snippetDraft) return;
    snippetTriggerRef.current = trigger;
    setSnippetError(null);
    setSnippetDraft({ ...rule });
  };

  const cancelSnippetEdit = () => {
    setSnippetDraft(null);
    setSnippetError(null);
  };

  const saveSnippetEdit = async () => {
    if (!snippetDraft || !snippetDraft.find.trim() || snippetBusy) return;
    const rule = { ...snippetDraft, find: snippetDraft.find.trim() };
    const exists = phraseReplacementRules.some(item => item.id === rule.id);
    const next = exists ? phraseReplacementRules.map(item => item.id === rule.id ? rule : item)
      : [rule, ...phraseReplacementRules];
    if (await persistPhraseRulesToDisk(next)) setSnippetDraft(null);
  };

  const addVocabWord = async (raw: string) => {
    const word = normalizeVocabWord(raw);
    if (!word) return;
    const deduped = Array.from(new Set([word, ...(vocabWords || [])]));
    await persistVocabWords(deduped);
    setVocabWordDraft('');
    setIsAddingVocabWord(false);
  };

  const removeVocabWord = async (word: string) => {
    const next = (vocabWords || []).filter((w) => w !== word);
    await persistVocabWords(next);
  };

  // Keep the color bar state aligned with the active theme.
  useEffect(() => {
    if (primary) {
      const [h] = hexToHsl(primary);
      setColorBarHue(previous => h === 0 && previous === 360 ? 360 : h);
      setAccentHexDraft(primary.toUpperCase());
    }
  }, [primary]);

  const applyAccentHex = () => {
    const hex = accentHexDraft.trim();
    if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
      const normalized = normalizeAccentColor(hex);
      setPrimary(normalized);
      setAccentHexDraft(normalized.toUpperCase());
    } else {
      setAccentHexDraft(primary.toUpperCase());
    }
  };

  const openExportPicker = async () => {
    setExportOpen(true);
    setExportStatus(null);
    setExportBusy(true);
    try {
      await storageService.init();
      const entries = await storageService.getAllActiveEntries();
      if (entries.length === 0) {
        setExportStatus('No transcriptions to export.');
        return;
      }
      const bounds = entries.reduce(
        (current, entry) => ({
          oldest: Math.min(current.oldest, entry.createdAt),
          newest: Math.max(current.newest, entry.createdAt),
        }),
        { oldest: Number.POSITIVE_INFINITY, newest: Number.NEGATIVE_INFINITY }
      );
      setExportFrom(toLocalDateTime(bounds.oldest));
      setExportTo(toLocalDateTime(bounds.newest));
    } catch (error) {
      console.error('[Settings] Failed to prepare transcription export:', error);
      setExportStatus('Could not load transcriptions.');
    } finally {
      setExportBusy(false);
    }
  };

  const exportTranscriptions = async (all: boolean) => {
    setExportBusy(true);
    setExportStatus(null);
    try {
      const entries = await storageService.getAllActiveEntries();
      const from = all ? undefined : new Date(exportFrom).getTime();
      const toStart = all ? undefined : new Date(exportTo).getTime();
      if (!all && (!Number.isFinite(from) || !Number.isFinite(toStart))) {
        setExportStatus('Choose both a start and end time.');
        return;
      }
      const to = toStart === undefined ? undefined : toStart + 59_999;
      const document = buildTranscriptionExport(entries, from, to);
      if (document.count === 0) {
        setExportStatus('No transcriptions fall within that time range.');
        return;
      }
      const result = await window.electronAPI.exportJson(document);
      if (result.success) {
        setExportStatus(`Exported ${document.count.toLocaleString()} transcription${document.count === 1 ? '' : 's'}.`);
      } else if (!result.canceled) {
        setExportStatus(result.error || 'Export failed.');
      }
    } catch (error) {
      console.error('[Settings] Failed to export transcriptions:', error);
      setExportStatus(error instanceof Error ? error.message : 'Export failed.');
    } finally {
      setExportBusy(false);
    }
  };

  const runGroqAction = async (action: () => Promise<void>, failure: string) => {
    setGroqBusy(true);
    setGroqError(null);
    try {
      await action();
    } catch (error) {
      setGroqError((error instanceof Error ? error.message : failure).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setGroqBusy(false);
    }
  };

  const saveGroqKey = () => runGroqAction(async () => {
    await window.electronAPI.interface.saveGroqApiKey(groqKeyDraft);
    setGroqKeySaved(true);
    setGroqKeyDraft('');
  }, 'Could not save the API key.');

  const removeGroqKey = () => runGroqAction(async () => {
    await window.electronAPI.interface.removeGroqApiKey();
    setGroqKeySaved(false);
    setGroqCleanupEnabled(false);
  }, 'Could not remove the API key.');

  const changeGroqCleanup = (enabled: boolean) => runGroqAction(async () => {
    await window.electronAPI.interface.setGroqCleanupEnabled(enabled);
    setGroqCleanupEnabled(enabled);
  }, 'Could not change Groq cleanup.');

  const selectMicrophone = async (value: string) => {
    const deviceName = value === 'system-default'
      ? null
      : value.startsWith('device-')
        ? microphoneState?.devices[Number(value.slice('device-'.length))]?.name
        : undefined;
    if (deviceName === undefined) return;

    setMicrophoneSelecting(true);
    setMicrophoneError(null);
    try {
      setMicrophoneState(await window.electronAPI.microphone.selectSystemInput(deviceName));
    } catch (error) {
      console.error('[Settings] Failed to select microphone:', error);
      setMicrophoneError(error instanceof Error ? error.message : 'Could not select microphone.');
    } finally {
      setMicrophoneSelecting(false);
    }
  };

  const selectedMicrophoneIndex = microphoneState?.selectedDeviceName
    ? microphoneState.devices.findIndex((device) => device.name === microphoneState.selectedDeviceName)
    : -1;
  const microphoneValue = microphoneState?.selectedDeviceName
    ? selectedMicrophoneIndex >= 0 ? `device-${selectedMicrophoneIndex}` : 'unavailable'
    : 'system-default';

  const snippetEditor = snippetDraft && (
    <form className="settings-snippet-editor" aria-label="Edit snippet"
      onSubmit={event => { event.preventDefault(); void saveSnippetEdit(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          if (!snippetBusy) cancelSnippetEdit();
        }
      }}>
      <label>Spoken phrase<input ref={snippetInputRef} type="text" value={snippetDraft.find} maxLength={200}
        placeholder="e.g. my signature" disabled={snippetBusy}
        onChange={event => setSnippetDraft({ ...snippetDraft, find: event.target.value })} /></label>
      <label>Replacement text<textarea value={snippetDraft.replace} rows={3} maxLength={1000}
        placeholder="The text Memo will insert…" disabled={snippetBusy}
        onChange={event => setSnippetDraft({ ...snippetDraft, replace: event.target.value })} /></label>
      <div className="settings-snippet-editor__footer">
        <label className="settings-snippet-enabled"><input type="checkbox" checked={snippetDraft.enabled !== false}
          disabled={snippetBusy} onChange={event => setSnippetDraft({ ...snippetDraft, enabled: event.target.checked })} />Enabled</label>
        <div className="settings-actions">
          <button type="button" className="settings-button" disabled={snippetBusy} onClick={cancelSnippetEdit}>Cancel</button>
          <button type="submit" className="settings-button settings-button--primary" disabled={snippetBusy || !snippetDraft.find.trim()}>
            {snippetBusy ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </form>
  );

  return (
    <div className="settings-page settings-dashboard" ref={pageRef} role="region" aria-label="Memo" tabIndex={-1}
      onKeyDown={handlePageKeyDown}>
        <div className="settings-shell">
          <aside className="settings-sidebar">
            {[{ label: 'Workspace', sections: SETTINGS_SECTIONS.slice(0, 3).filter(item => item.id !== 'capture' || window.electronAPI.platform === 'darwin') },
              { label: 'Settings', sections: SETTINGS_SECTIONS.slice(3) }].map(group => (
              <nav key={group.label} className="settings-nav-group" aria-label={group.label}>
                <span className="settings-nav-label" aria-hidden="true">{group.label}</span>
                {group.sections.map(section => (
              <button key={section.id} type="button" className="settings-nav-item"
                data-capture={section.id === 'capture' ? capture.status?.state : undefined}
                aria-label={section.label} title={section.label}
                aria-current={activeSection === section.id ? 'page' : undefined}
                aria-controls={`settings-panel-${section.id}`}
                onClick={() => setActiveSection(section.id)}>
                <SectionIcon section={section.id} />
                <span>{section.label}</span>
              </button>
                ))}
              </nav>
            ))}
            {sidebarFooter && <div className="settings-sidebar-footer">{sidebarFooter}</div>}
          </aside>
          <main className="settings-content" data-section={activeSection} ref={contentRef}>
            {activeSection !== 'home' && activeSection !== 'capture' && <header className={`settings-page-heading${activeSection === 'snippets' ? ' settings-page-heading--snippets' : ''}`}>
              <h1>{SETTINGS_SECTIONS.find(section => section.id === activeSection)?.label}</h1>
              <p className="settings-help">{activeSection === 'activity' ? 'Your dictation usage and transcription exports.'
                : activeSection === 'general' ? 'Shortcuts, recording, and how Memo runs on your computer.'
                : activeSection === 'snippets' ? 'Replace a spoken phrase with your saved text.'
                : 'The words Memo recognizes, how text is cleaned up, and when it is sent.'}</p>
              {activeSection === 'snippets' && <button type="button" className="settings-button settings-snippet-add" disabled={snippetBusy || !!snippetDraft}
                onClick={event => addPhraseRule(event.currentTarget)}>Add new</button>}
            </header>}
            <section id="settings-panel-home" className="settings-panel settings-panel--home" aria-label="Home" hidden={activeSection !== 'home'}>
              {children}
            </section>
            {window.electronAPI.platform === 'darwin' && <section id="settings-panel-capture" className="settings-panel settings-panel--home" aria-label="Capture" hidden={activeSection !== 'capture'}>
              {activeSection === 'capture' && <CapturePanel status={capture.status} />}
            </section>}
            <section id="settings-panel-activity" className="settings-panel" aria-label="Activity" hidden={activeSection !== 'activity'}>
              <section className="settings-activity-panel" aria-label="Dictation activity">
                {activeSection === 'activity' && <ActivityInsights />}
                <div className="settings-export-actions">
                  <button type="button" className="settings-text-button settings-text-button--accent" aria-expanded={exportOpen} aria-controls="settings-export"
                    onClick={() => {
                      if (exportOpen) { setExportOpen(false); setExportStatus(null); }
                      else { void openExportPicker(); }
                    }}>Export JSON <span aria-hidden="true">↗</span></button>
                </div>
                {exportOpen && (
                  <section id="settings-export" className="settings-export" aria-label="Export transcriptions">
                    <h2>Export transcriptions</h2>
                    <p className="settings-help">Save all your transcriptions or choose a time range.</p>
                    <div className="settings-export__dates">
                      <label>From<input type="datetime-local" value={exportFrom} disabled={exportBusy}
                        onChange={event => setExportFrom(event.target.value)} /></label>
                      <label>To<input type="datetime-local" value={exportTo} disabled={exportBusy}
                        onChange={event => setExportTo(event.target.value)} /></label>
                    </div>
                    {exportStatus && <p role="status" className="settings-help">{exportStatus}</p>}
                    <div className="settings-actions">
                      <button type="button" className="settings-button" disabled={exportBusy}
                        onClick={() => void exportTranscriptions(true)}>Export all</button>
                      <button type="button" className="settings-button settings-button--primary" disabled={exportBusy || !exportFrom || !exportTo}
                        onClick={() => void exportTranscriptions(false)}>{exportBusy ? 'Preparing…' : 'Export range'}</button>
                    </div>
                  </section>
                )}
              </section>
            </section>
            <section id="settings-panel-general" className="settings-panel settings-stack" aria-label="General" hidden={activeSection !== 'general'}>
              <SettingsGroup title="Shortcuts">
                <section className="settings-shortcuts" aria-label="Keyboard shortcuts" aria-busy={hotkeySaving}>
                    {window.electronAPI.platform === 'win32' && <p className="settings-help">Choose a key or combination, such as Right Control or F8. Most Windows keyboards do not expose the Fn key to apps; F1–F12 are separate keys.</p>}
                  {([
                    { kind: 'hotkey', title: 'Push to talk', description: 'Hold to record. Release to transcribe.', value: recordingHotkey, fallback: DEFAULT_RECORDING_HOTKEY },
                    { kind: 'lockHotkey', title: 'Recording lock', description: 'Press to start recording. Press again to stop.', value: lockHotkey, fallback: 'function+controlleft' },
                    { kind: 'glassHotkey', title: appShortcut?.legacyVoiceName ? 'Voice assistant' : 'Open app', description: appShortcut?.legacyVoiceName ? (glassHotkey === DEFAULT_GLASS_HOTKEY ? 'Tap Fn, then hold Fn to speak. Release to send to your assistant.' : 'Hold to speak. Release to send to your assistant.') : glassHotkey === DEFAULT_GLASS_HOTKEY ? 'Double-tap Fn to open your selected app.' : 'Press to open your selected app.', value: glassHotkey, fallback: DEFAULT_GLASS_HOTKEY },
                  ] as const).filter(shortcut => shortcut.kind !== 'glassHotkey' || window.electronAPI.platform === 'darwin').map(shortcut => <div key={shortcut.kind} className="settings-tile settings-shortcut-row">
                    <div className="settings-shortcut-copy"><h3>{shortcut.title}</h3><p>{shortcut.description}</p></div>
                    <div className="settings-shortcut-controls">
                      <button type="button" className="settings-shortcut-recorder" data-listening={captureTarget === shortcut.kind}
                        aria-label={`Record ${shortcut.title.toLowerCase()} shortcut`}
                        disabled={!hotkeyLoaded || hotkeySaving || (captureTarget !== null && captureTarget !== shortcut.kind) || captureStarting}
                        onClick={() => { if (!captureTarget) void beginShortcutCapture(shortcut.kind); }}>
                        <span className="settings-shortcut-keys">
                          {captureTarget === shortcut.kind && captureKeys.length === 0 ? <span>{captureStarting ? 'Preparing…' : 'Press keys…'}</span>
                            : (captureTarget === shortcut.kind ? captureKeys.map(key => recordingHotkeyLabel(key)) : (shortcut.kind === 'glassHotkey' && shortcut.value === DEFAULT_GLASS_HOTKEY ? ['Fn', appShortcut?.legacyVoiceName ? 'Fn (hold)' : 'Fn'] : recordingHotkeyParts(shortcut.value)).map(key => shortcut.kind === 'lockHotkey' && normalizeRecordingHotkey(shortcut.value) === 'function+controlleft' && key === 'Left Control' ? 'Control' : shortcut.kind === 'glassHotkey' && normalizeRecordingHotkey(shortcut.value) === 'function+altleft' && key === 'Left Option' ? 'Option' : key)).map((key, index) => <kbd key={index}>{key}</kbd>)}
                        </span>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="m16 3 5 5-12 12-6 1 1-6L16 3ZM13 6l5 5" /></svg>
                      </button>
                      <button type="button" className="settings-text-button" disabled={!hotkeyLoaded || hotkeySaving || captureTarget !== null || (shortcut.kind === 'glassHotkey' ? shortcut.value === shortcut.fallback : normalizeRecordingHotkey(shortcut.value) === normalizeRecordingHotkey(shortcut.fallback))}
                        onClick={() => { void changeRecordingHotkey(shortcut.fallback, shortcut.kind); }}>Reset</button>
                    </div>
                  </div>)}
                  {(captureTarget || hotkeySaving) && <p className="settings-help" role="status">{captureTarget ? 'Press and release your shortcut. Escape cancels.' : 'Saving shortcut…'}</p>}
                  {captureTarget && <button type="button" className="settings-text-button" onClick={() => { void window.electronAPI.interface.endHotkeyCapture(); }}>Cancel</button>}
                  {hotkeyError && <p className="settings-error" role="alert">{hotkeyError}</p>}
                </section>
                {window.electronAPI.platform === 'darwin' && <section className="settings-tile" aria-labelledby="shortcut-app-title" aria-busy={appShortcutBusy}>
                  <label id="shortcut-app-title" className="settings-tile__title" htmlFor="shortcut-app">{glassHotkey === DEFAULT_GLASS_HOTKEY ? 'Open with Fn+Fn' : 'Shortcut app'}</label>
                  <p className="settings-help">Choose Glass for voice, or open another app.</p>
                  <AppShortcutPicker state={appShortcut} labelId="shortcut-app-title"
                    disabled={appShortcutBusy || captureTarget !== null || hotkeySaving}
                    onChange={target => void selectAppShortcut(target)} />
                  {appShortcutBusy && <p className="settings-help" role="status">Saving…</p>}
                  {appShortcutError && <p role="alert" className="settings-error">{appShortcutError}</p>}
                </section>}
              </SettingsGroup>
              <SettingsGroup title="Recording">
                <section className="settings-tile settings-tile--wide" aria-labelledby="settings-input-title">
                  <h3 id="settings-input-title">Microphone</h3>
                  <p className="settings-help">Choose where Memo listens.</p>
                  <label className="settings-sr-only" htmlFor="microphone-input">Mic input</label>
                  <select id="microphone-input" value={microphoneValue} disabled={!microphoneState || microphoneSelecting}
                    onChange={event => void selectMicrophone(event.target.value)}>
                    {microphoneState?.selectedDeviceName && selectedMicrophoneIndex < 0 && (
                      <option value="unavailable" disabled>{microphoneState.selectedDeviceName} — Unavailable</option>
                    )}
                    <option value="system-default">{microphoneState?.defaultDeviceName ? `System Default — ${microphoneState.defaultDeviceName}` : 'System Default'}</option>
                    {microphoneState?.devices.map((device, index) => <option key={device.name} value={`device-${index}`}>{device.name}</option>)}
                  </select>
                  {microphoneError && <p role="alert" className="settings-error">{microphoneError}</p>}
                </section>

                <ToggleTile title="Hands free" checked={handsFreeMode} disabled={dictationSettingBusy}
                  description={`Speak to record. Pause to transcribe. The ${recordingHotkeyLabel(recordingHotkey)} key still works.`}
                  onChange={enabled => void changeDictationSetting(window.electronAPI.interface.setHandsFreeMode, enabled)} />
                <ToggleTile title="Dictation sounds" checked={dictationSounds}
                  description="Play a short sound when recording starts and stops. Silent in Hands free."
                  onChange={async enabled => { setDictationSounds(enabled); await window.electronAPI.interface.setDictationSounds(enabled); }} />
                {window.electronAPI.platform === 'win32' && <section className="settings-tile settings-tile--wide" aria-label="Speech model">
                  <h3>Speech model</h3>
                  <p className="settings-help">Compare local models. Nemotron recognizes speech while you talk and falls back to Whisper Base if it fails.</p>
                  <label className="settings-sr-only" htmlFor="windows-speech-model">Selected speech model</label>
                  <select id="windows-speech-model" value={speechModel} disabled={speechModelSaving}
                    onChange={event => void changeSpeechModel(event.target.value as 'whisper-base.en-q5_1' | 'nemotron-streaming')}>
                    <option value="whisper-base.en-q5_1">Whisper Base — resident CPU</option>
                    <option value="nemotron-streaming">Conomo — Nemotron streaming</option>
                    {speechModel !== 'whisper-base.en-q5_1' && speechModel !== 'nemotron-streaming' && <option value={speechModel}>Current Whisper model</option>}
                  </select>
                  <p className="settings-help" role="status">{speechModelSaving ? 'Switching model…' : 'Selection applies to the next dictation. Models stay loaded between recordings.'}</p>
                  {latestLatency && <p className="settings-help" role="status">Last dictation: {(latestLatency.releaseToTextMs / 1000).toFixed(2)} s from release to text · {latestLatency.backend}{latestLatency.fallbackUsed ? ' · Whisper Base fallback used' : ''}</p>}
                  {speechModelError && <p className="settings-error" role="alert">{speechModelError}</p>}
                </section>}
                <ToggleTile title="Save dictation audio" checked={saveAudio} description="Keep recordings alongside your transcriptions."
                  onChange={async enabled => { setSaveAudio(enabled); await window.electronAPI.interface.setSaveAudio(enabled); }} />
                {dictationSettingError && <p role="alert" className="settings-error">{dictationSettingError}</p>}
              </SettingsGroup>
              {window.electronAPI.platform === 'darwin' && <CaptureControls {...capture} />}
              <SettingsGroup title="App & appearance">
                <ToggleTile title="Start at login" checked={startAtLogin} description="Have Memo ready when you sign in to your computer."
                  onChange={async enabled => { setStartAtLogin(enabled); await window.electronAPI.interface.setStartAtLogin(enabled); }} />
                <section className="settings-tile" aria-labelledby="settings-accent-color-title">
                  <div className="settings-tile__top">
                    <h3 id="settings-accent-color-title">Accent color</h3>
                    <input type="color" className="settings-color-dot" aria-label="Custom accent color" title="Choose a custom accent color"
                      value={primary} onChange={event => setPrimary(event.target.value)} />
                  </div>
                  <p className="settings-help">Choose a soft accent, or use the dot for a custom shade.</p>
                  <label className="settings-sr-only" htmlFor="settings-hue">Accent color hue</label>
                  <input id="settings-hue" className="settings-hue" type="range" min="0" max="360" value={colorBarHue}
                    style={{ background: ACCENT_HUE_GRADIENT }}
                    aria-valuetext={`${colorBarHue} degrees, ${primary}`}
                    onChange={event => { const hue = Number(event.target.value); setColorBarHue(hue); setPrimary(accentColorAtHue(hue)); }} />
                  <div className="settings-color-controls">
                    <div className="settings-color-presets" role="group" aria-label="Accent color presets">
                      {ACCENT_PRESETS.map(preset => <button key={preset.name} type="button" className="settings-color-preset"
                        aria-label={`${preset.name} accent`} title={preset.name} aria-pressed={primary === preset.color}
                        style={{ background: preset.color }} onClick={() => setPrimary(preset.color)} />)}
                    </div>
                    <label className="settings-sr-only" htmlFor="settings-accent-hex">Accent color hex value</label>
                    <input id="settings-accent-hex" type="text" className="settings-color-value" value={accentHexDraft}
                      spellCheck={false} autoComplete="off" maxLength={7} onChange={event => setAccentHexDraft(event.target.value)}
                      onBlur={applyAccentHex} onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); applyAccentHex(); }
                        if (event.key === 'Escape') { event.stopPropagation(); setAccentHexDraft(primary.toUpperCase()); }
                      }} />
                  </div>
                </section>
              </SettingsGroup>
              {window.electronAPI.platform === 'darwin' && activeSection === 'general' && <McpSetup />}
            </section>
            <section id="settings-panel-writing" className="settings-panel settings-stack" aria-label="Writing" hidden={activeSection !== 'writing'}>
              <div className="settings-grid">
                <section className="settings-tile settings-tile--wide" aria-labelledby="settings-vocab-title">
                  <div className="settings-tile__top">
                    <h3 id="settings-vocab-title">Vocabulary</h3>
                    <span className="settings-badge">{vocabWords.length} {vocabWords.length === 1 ? 'word' : 'words'}</span>
                  </div>
                  <p className="settings-help">Help Memo recognize names and words you use.</p>
                  {isAddingVocabWord && <form className="settings-vocab-form" onSubmit={event => { event.preventDefault(); void addVocabWord(vocabWordDraft); }}>
                    <label className="settings-sr-only" htmlFor="settings-new-word">New vocabulary word</label>
                    <input id="settings-new-word" ref={vocabInputRef} type="text" value={vocabWordDraft}
                      onChange={event => setVocabWordDraft(event.target.value)} placeholder="Name or word…"
                      onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setIsAddingVocabWord(false); setVocabWordDraft(''); } }} />
                    <button type="submit" className="settings-button settings-button--primary" disabled={!vocabWordDraft.trim()}>Add</button>
                    <button type="button" className="settings-text-button" onClick={() => { setIsAddingVocabWord(false); setVocabWordDraft(''); }}>Cancel</button>
                  </form>}
                  <div className="settings-vocab">
                    {!isAddingVocabWord && <button type="button" className="settings-button settings-button--neutral" onClick={() => { setIsAddingVocabWord(true); setVocabWordDraft(''); }}>+ Add word</button>}
                    {vocabWords.map(word => <button key={word} type="button" className="settings-word"
                      onClick={() => void removeVocabWord(word)} aria-label={`Remove ${word}`} title={`Remove ${word}`}>{word}<span aria-hidden="true">×</span></button>)}
                  </div>
                </section>
              </div>
              <SettingsGroup title="Text cleanup">
                <section className="settings-tile settings-tile--wide" aria-labelledby="settings-groq-title" aria-busy={groqBusy}>
                  <div className="settings-tile__top">
                    <h3 id="settings-groq-title">Groq API key</h3>
                    <span className="settings-badge">{groqKeySaved ? 'Key saved' : 'Optional'}</span>
                  </div>
                  <p className="settings-help">Add your own API key to enable Groq cleanup.</p>
                  {groqKeySaved ? <div className="settings-groq-key">
                    <span>API key saved and encrypted on this computer.</span>
                    <button type="button" className="settings-text-button settings-text-button--danger" disabled={groqBusy}
                      onClick={() => void removeGroqKey()}>Remove key</button>
                  </div> : <>
                    <form className="settings-vocab-form" onSubmit={event => { event.preventDefault(); void saveGroqKey(); }}>
                      <label className="settings-sr-only" htmlFor="settings-groq-key">Groq API key</label>
                      <input id="settings-groq-key" type="password" autoComplete="off" spellCheck={false} value={groqKeyDraft}
                        placeholder="Paste your API key…" disabled={groqBusy}
                        onChange={event => { setGroqKeyDraft(event.target.value); setGroqError(null); }} />
                      <button type="submit" className="settings-button settings-button--primary" disabled={groqBusy || !groqKeyDraft.trim()}>
                        {groqBusy ? 'Testing…' : 'Save'}</button>
                    </form>
                    <button type="button" className="settings-text-button settings-text-button--accent settings-groq-link"
                      onClick={() => { void window.electronAPI.interface.openGroqKeysPage(); }}>Get a key from Groq <span aria-hidden="true">↗</span></button>
                  </>}
                  {groqError && <p role="alert" className="settings-error">{groqError}</p>}
                </section>
                <ToggleTile title="Groq cleanup" checked={groqCleanupEnabled} disabled={!groqKeySaved || groqBusy} requires={!groqKeySaved ? 'a Groq key' : undefined}
                  description="Send on-device dictation text to Groq to remove fillers and fix grammar and punctuation. Audio stays on this device."
                  onChange={enabled => void changeGroqCleanup(enabled)} />
                {window.electronAPI.platform !== 'win32' && <ToggleTile experimental title="Email formatting"
                  checked={experimentalEmailFormatting} disabled={!groqCleanupEnabled || dictationSettingBusy} requires="Groq cleanup"
                  description="Use Groq cleanup to format dictation as email in Gmail and Safari."
                  onChange={enabled => void changeDictationSetting(window.electronAPI.interface.setExperimentalEmailFormatting, enabled)} />}
              </SettingsGroup>
              <SettingsGroup title="Sending">
                <ToggleTile title="Send immediately" checked={sendImmediately === true} disabled={sendImmediately === null || dictationSettingBusy}
                  description="Paste each dictation and press Return automatically. This can send messages."
                  onChange={enabled => void changeDictationSetting(window.electronAPI.interface.setSendImmediately, enabled)} />
                <ToggleTile title='Say “Enter” to submit' checked={sayEnterToPressEnter} disabled={dictationSettingBusy}
                  description='End dictation with “enter” to paste and press Return.'
                  onChange={enabled => void changeDictationSetting(window.electronAPI.interface.setSayEnterToPressEnter, enabled)} />
                {dictationSettingError && <p role="alert" className="settings-error">{dictationSettingError}</p>}
              </SettingsGroup>
            </section>
            <section id="settings-panel-snippets" className="settings-panel" aria-label="Snippets" hidden={activeSection !== 'snippets'}>
              <div className="settings-snippet-section">
                {snippetDraft && !phraseReplacementRules.some(rule => rule.id === snippetDraft.id) && snippetEditor}
                <div className="settings-snippets" role="list" aria-label="Saved snippets">
                  {phraseReplacementRules.map(rule => <div key={rule.id} className="settings-snippet" role="listitem"
                    data-disabled={rule.enabled === false} data-editing={snippetDraft?.id === rule.id}>
                    <div className="settings-snippet-row">
                      <button type="button" className="settings-snippet-preview" disabled={snippetBusy || (!!snippetDraft && snippetDraft.id !== rule.id)}
                        aria-label={`Edit snippet: ${rule.find}`} title={`${rule.find} → ${rule.replace}`}
                        aria-expanded={snippetDraft?.id === rule.id} onClick={event => editPhraseRule(rule, event.currentTarget)}>
                        <span className="settings-snippet-phrase">{rule.find}</span><span aria-hidden="true">→</span>
                        <span className="settings-snippet-replacement">{rule.replace || 'Empty replacement'}</span>
                      </button>
                      {rule.enabled === false && <span className="settings-snippet-paused" title="Disabled">Off</span>}
                      <div className="settings-snippet-row__actions">
                        <button type="button" disabled={snippetBusy || (!!snippetDraft && snippetDraft.id !== rule.id)} aria-label={`Edit ${rule.find}`} title="Edit snippet"
                          onClick={event => editPhraseRule(rule, event.currentTarget)}>
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="m16 3 5 5-12 12-6 1 1-6L16 3ZM13 6l5 5" />
                          </svg>
                        </button>
                        <button type="button" disabled={snippetBusy || !!snippetDraft} aria-label={`Delete ${rule.find}`} title="Delete snippet"
                          onClick={() => void removePhraseRule(rule.id)}>
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                          </svg>
                        </button>
                      </div>
                    </div>
                    {snippetDraft?.id === rule.id && snippetEditor}
                  </div>)}
                </div>
                {!phraseReplacementRules.length && !snippetDraft && <p className="settings-snippet-empty">No snippets yet. Add a phrase you often say.</p>}
                {snippetError && <p role="alert" className="settings-error">{snippetError}</p>}
              </div>
            </section>
            {activeSection !== 'home' && activeSection !== 'activity' && activeSection !== 'capture' && <footer className="settings-footer">{activeSection === 'snippets' ? 'Snippet edits save when you select Save.' : activeSection === 'writing' ? 'Settings save automatically. Use Save to add an API key.' : 'Changes save automatically.'}</footer>}
          </main>
        </div>
    </div>
  );
};
