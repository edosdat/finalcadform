import React, { useCallback, useEffect, useRef, useState } from 'react';

/* ------------------------------------------------------------------------
 * Contrôle terrain — remplissage vocal en temps réel
 * ------------------------------------------------------------------------
 * Fichier unique (App.jsx + styles) volontairement auto-suffisant :
 * - 3 champs du formulaire toujours visibles et éditables à la main
 * - Micro -> MediaRecorder -> segmentation par silence (~1.5s)
 * - Chaque segment part en POST multipart/form-data vers VITE_WEBHOOK_URL
 * - Les réponses (updates de champs) sont appliquées dès leur arrivée,
 *   dans n'importe quel ordre, sans bloquer l'enregistrement en cours
 * ------------------------------------------------------------------------ */

// Bascule cet interrupteur à `false` une fois ton flux n8n branché sur
// VITE_WEBHOOK_URL : le fetch réel prendra alors le relais du mock.
const MOCK_MODE = true;

const WEBHOOK_URL =
  import.meta.env.VITE_WEBHOOK_URL || 'https://your-n8n-instance.example.com/webhook/controle-terrain';

const CONFORMITE_OPTIONS = ['conforme', 'non conforme'];

const SILENCE_THRESHOLD = 0.02; // niveau RMS (0-1) en dessous duquel on considère qu'il y a silence
const SILENCE_DURATION_MS = 1500; // durée de silence avant de clôturer un segment
const MIN_SEGMENT_DURATION_MS = 500; // évite de couper des segments quasi vides

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function makeId() {
  return Math.random().toString(36).slice(2, 10);
}

/* ---------------------------- Mock webhook ---------------------------- */
// Simule une réponse n8n avec un peu de latence réseau et des mises à jour
// plausibles. Remplacé par le vrai fetch quand MOCK_MODE === false.
function mockWebhookCall() {
  return new Promise((resolve) => {
    const delay = 900 + Math.random() * 1600;
    setTimeout(() => {
      const pool = [
        { field_id: 'commentaire', value: 'Fissure visible sur le mur nord, à surveiller.' },
        { field_id: 'commentaire', value: "Aucune anomalie constatée lors de l'inspection." },
        { field_id: 'conformite', value: 'conforme' },
        { field_id: 'conformite', value: 'non conforme' },
        { field_id: 'date_controle', value: todayISO() },
      ];
      const count = 1 + Math.floor(Math.random() * 2);
      const updates = [...pool].sort(() => Math.random() - 0.5).slice(0, count);
      resolve({ updates });
    }, delay);
  });
}

async function sendSegment(blob, segmentIndex) {
  const formData = new FormData();
  formData.append('audio', blob, `segment-${segmentIndex}.webm`);
  formData.append('segment_index', String(segmentIndex));
  formData.append('mimetype', blob.type || 'audio/webm');

  if (MOCK_MODE) {
    return mockWebhookCall();
  }

  const response = await fetch(WEBHOOK_URL, {
    method: 'POST',
    body: formData,
  });
  if (!response.ok) {
    throw new Error(`Webhook a répondu ${response.status}`);
  }
  return response.json();
}

/* ------------------------------- App ----------------------------------- */

export default function App() {
  const [fields, setFields] = useState({
    commentaire: '',
    conformite: '',
    date_controle: '',
  });
  const [flashing, setFlashing] = useState({}); // { field_id: true }
  const [isRecording, setIsRecording] = useState(false);
  const [isSupported, setIsSupported] = useState(true);
  const [micError, setMicError] = useState('');
  const [pendingSegments, setPendingSegments] = useState([]); // [{id, index}]
  const [toasts, setToasts] = useState([]); // [{id, text, kind}]

  const streamRef = useRef(null);
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const recorderRef = useRef(null);
  const chunksRef = useRef([]);
  const rafRef = useRef(null);
  const segmentIndexRef = useRef(0);
  const lastSoundTimeRef = useRef(0);
  const segmentStartTimeRef = useRef(0);
  const hasSpeechRef = useRef(false);
  const isRecordingRef = useRef(false);
  const barsRef = useRef([]);
  const flashTimersRef = useRef({});

  useEffect(() => {
    const supported =
      typeof window !== 'undefined' &&
      !!window.MediaRecorder &&
      !!navigator.mediaDevices &&
      !!navigator.mediaDevices.getUserMedia;
    setIsSupported(supported);
  }, []);

  useEffect(() => {
    return () => {
      stopEverything();
      Object.values(flashTimersRef.current).forEach(clearTimeout);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pushToast = useCallback((text, kind = 'info') => {
    const id = makeId();
    setToasts((prev) => [...prev, { id, text, kind }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2200);
  }, []);

  const flashField = useCallback((fieldId) => {
    setFlashing((prev) => ({ ...prev, [fieldId]: true }));
    clearTimeout(flashTimersRef.current[fieldId]);
    flashTimersRef.current[fieldId] = setTimeout(() => {
      setFlashing((prev) => {
        const next = { ...prev };
        delete next[fieldId];
        return next;
      });
    }, 1200);
  }, []);

  const applyUpdates = useCallback(
    (updates) => {
      if (!Array.isArray(updates) || updates.length === 0) return;
      setFields((prev) => {
        const next = { ...prev };
        updates.forEach(({ field_id, value }) => {
          if (field_id in next) {
            next[field_id] = value;
          }
        });
        return next;
      });
      updates.forEach(({ field_id }) => {
        if (field_id in fields) flashField(field_id);
      });
    },
    [fields, flashField]
  );

  const handleManualChange = (fieldId, value) => {
    setFields((prev) => ({ ...prev, [fieldId]: value }));
  };

  /* --------------------------- Audio pipeline --------------------------- */

  const drawLevel = useCallback((level) => {
    barsRef.current.forEach((el, i) => {
      if (!el) return;
      const phase = Math.sin(Date.now() / 140 + i * 1.3) * 0.15;
      const scale = Math.min(1, Math.max(0.08, level * 2.6 + phase));
      el.style.transform = `scaleY(${scale})`;
    });
  }, []);

  const analyseLoop = useCallback(() => {
    const analyser = analyserRef.current;
    if (!analyser) return;
    const data = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(data);

    let sumSquares = 0;
    for (let i = 0; i < data.length; i++) {
      const normalized = (data[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / data.length);

    drawLevel(rms);

    const now = Date.now();
    if (rms > SILENCE_THRESHOLD) {
      lastSoundTimeRef.current = now;
      hasSpeechRef.current = true;
    }

    const silenceElapsed = now - lastSoundTimeRef.current;
    const segmentElapsed = now - segmentStartTimeRef.current;

    if (
      isRecordingRef.current &&
      hasSpeechRef.current &&
      silenceElapsed >= SILENCE_DURATION_MS &&
      segmentElapsed >= MIN_SEGMENT_DURATION_MS
    ) {
      cutSegment();
    }

    rafRef.current = requestAnimationFrame(analyseLoop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawLevel]);

  const startNewRecorderSegment = useCallback(() => {
    const stream = streamRef.current;
    if (!stream) return;

    let mimeType = 'audio/webm;codecs=opus';
    if (window.MediaRecorder.isTypeSupported && !window.MediaRecorder.isTypeSupported(mimeType)) {
      mimeType = 'audio/webm';
    }

    const recorder = new MediaRecorder(stream, { mimeType });
    chunksRef.current = [];
    segmentStartTimeRef.current = Date.now();
    hasSpeechRef.current = false;
    lastSoundTimeRef.current = Date.now();

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
    };

    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mimeType });
      chunksRef.current = [];
      if (blob.size > 0) {
        void uploadSegment(blob);
      }
      if (isRecordingRef.current) {
        startNewRecorderSegment();
      }
    };

    recorder.start();
    recorderRef.current = recorder;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cutSegment = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state === 'recording') {
      recorder.stop(); // onstop() enchaîne l'upload + démarre le segment suivant
    }
  }, []);

  const uploadSegment = useCallback(
    async (blob) => {
      const index = segmentIndexRef.current++;
      const segmentId = makeId();
      setPendingSegments((prev) => [...prev, { id: segmentId, index }]);

      try {
        const result = await sendSegment(blob, index);
        applyUpdates(result?.updates);
        pushToast(`Segment ${index + 1} traité ✓`, 'success');
      } catch (err) {
        pushToast(`Segment ${index + 1} : échec d'envoi`, 'error');
      } finally {
        setPendingSegments((prev) => prev.filter((s) => s.id !== segmentId));
      }
    },
    [applyUpdates, pushToast]
  );

  const startRecording = useCallback(async () => {
    setMicError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      const audioContext = new AudioContextClass();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);

      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      isRecordingRef.current = true;
      setIsRecording(true);

      startNewRecorderSegment();
      rafRef.current = requestAnimationFrame(analyseLoop);
    } catch (err) {
      setMicError(
        err && err.name === 'NotAllowedError'
          ? "Accès au micro refusé. Autorise le micro dans les réglages du navigateur."
          : "Impossible d'accéder au micro sur cet appareil."
      );
    }
  }, [analyseLoop, startNewRecorderSegment]);

  const stopEverything = useCallback(() => {
    isRecordingRef.current = false;
    setIsRecording(false);

    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;

    const recorder = recorderRef.current;
    if (recorder) {
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType });
        chunksRef.current = [];
        if (blob.size > 0) void uploadSegment(blob);
      };
      if (recorder.state !== 'inactive') recorder.stop();
    }
    recorderRef.current = null;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;

    barsRef.current.forEach((el) => {
      if (el) el.style.transform = 'scaleY(0.08)';
    });
  }, [uploadSegment]);

  const toggleRecording = () => {
    if (isRecording) {
      stopEverything();
    } else {
      startRecording();
    }
  };

  return (
    <div className="app">
      <StyleSheet />

      <header className="header">
        <h1>Contrôle terrain</h1>
        <p className="subtitle">Dictez, corrigez si besoin, validez sur place.</p>
      </header>

      {!isSupported && (
        <div className="banner banner--error" role="alert">
          L'enregistrement audio n'est pas supporté par ce navigateur. Utilise Chrome ou Safari
          récents, ou saisis le formulaire manuellement ci-dessous.
        </div>
      )}

      {micError && (
        <div className="banner banner--error" role="alert">
          {micError}
        </div>
      )}

      <main className="form">
        <Field
          label="Date du contrôle"
          flashing={!!flashing.date_controle}
        >
          <input
            type="date"
            className="input"
            value={fields.date_controle}
            onChange={(e) => handleManualChange('date_controle', e.target.value)}
          />
        </Field>

        <Field label="Conformité" flashing={!!flashing.conformite}>
          <div className="segmented">
            {CONFORMITE_OPTIONS.map((opt) => (
              <button
                key={opt}
                type="button"
                className={
                  'segmented__option' +
                  (fields.conformite === opt ? ' segmented__option--active' : '') +
                  (opt === 'non conforme' ? ' segmented__option--danger' : ' segmented__option--ok')
                }
                onClick={() => handleManualChange('conformite', opt)}
              >
                {opt === 'conforme' ? 'Conforme' : 'Non conforme'}
              </button>
            ))}
          </div>
        </Field>

        <Field label="Commentaire" flashing={!!flashing.commentaire}>
          <textarea
            className="textarea"
            rows={5}
            placeholder="Observations sur site…"
            value={fields.commentaire}
            onChange={(e) => handleManualChange('commentaire', e.target.value)}
          />
        </Field>
      </main>

      <div className="status-row" aria-live="polite">
        {pendingSegments.length > 0 && (
          <span className="status-pill">
            <span className="spinner" />
            {pendingSegments.length === 1
              ? 'Segment en cours de traitement…'
              : `${pendingSegments.length} segments en cours de traitement…`}
          </span>
        )}
      </div>

      <footer className="mic-dock">
        {isRecording && (
          <div className="waveform" aria-hidden="true">
            {Array.from({ length: 5 }).map((_, i) => (
              <span
                key={i}
                className="waveform__bar"
                ref={(el) => (barsRef.current[i] = el)}
              />
            ))}
          </div>
        )}

        <button
          type="button"
          className={'mic-button' + (isRecording ? ' mic-button--recording' : '')}
          onClick={toggleRecording}
          disabled={!isSupported}
          aria-pressed={isRecording}
          aria-label={isRecording ? "Arrêter l'enregistrement" : "Démarrer l'enregistrement"}
        >
          <MicIcon />
        </button>
        <span className="mic-label">
          {isRecording ? "Écoute en cours… touchez pour arrêter" : 'Touchez pour dicter'}
        </span>
      </footer>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

function Field({ label, flashing, children }) {
  return (
    <div className={'field' + (flashing ? ' field--flash' : '')}>
      <label className="field__label">{label}</label>
      {children}
    </div>
  );
}

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" width="34" height="34" fill="none" aria-hidden="true">
      <path
        d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z"
        fill="currentColor"
      />
      <path
        d="M19 11a7 7 0 0 1-14 0M12 18v3"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function StyleSheet() {
  return (
    <style>{`
      :root {
        --bg: #0f172a;
        --surface: #ffffff;
        --ink: #0f172a;
        --muted: #5b6472;
        --accent: #2563eb;
        --ok: #15803d;
        --ok-bg: #dcfce7;
        --danger: #b91c1c;
        --danger-bg: #fee2e2;
        --flash: #fef08a;
        --border: #d7dce3;
        color-scheme: light;
      }

      * { box-sizing: border-box; }

      html, body, #root {
        height: 100%;
      }

      body {
        margin: 0;
        background: #eef1f5;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        color: var(--ink);
        -webkit-tap-highlight-color: transparent;
      }

      .app {
        max-width: 560px;
        margin: 0 auto;
        min-height: 100vh;
        display: flex;
        flex-direction: column;
        padding: env(safe-area-inset-top) 16px calc(160px + env(safe-area-inset-bottom));
        gap: 16px;
      }

      .header {
        padding-top: 20px;
      }
      .header h1 {
        margin: 0;
        font-size: 1.6rem;
        font-weight: 800;
        letter-spacing: -0.01em;
      }
      .subtitle {
        margin: 4px 0 0;
        color: var(--muted);
        font-size: 0.95rem;
      }

      .banner {
        padding: 12px 14px;
        border-radius: 12px;
        font-size: 0.95rem;
        font-weight: 600;
        line-height: 1.4;
      }
      .banner--error {
        background: var(--danger-bg);
        color: var(--danger);
        border: 1px solid #fca5a5;
      }

      .form {
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .field {
        background: var(--surface);
        border-radius: 16px;
        padding: 14px 16px 16px;
        border: 1px solid var(--border);
        box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
        transition: background-color 0.3s ease, box-shadow 0.3s ease;
      }
      .field--flash {
        background-color: var(--flash);
        box-shadow: 0 0 0 3px #facc15;
        animation: flashPulse 1.2s ease;
      }
      @keyframes flashPulse {
        0% { background-color: var(--flash); }
        70% { background-color: var(--flash); }
        100% { background-color: var(--surface); }
      }

      .field__label {
        display: block;
        font-size: 0.82rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--muted);
        margin-bottom: 8px;
      }

      .input, .textarea {
        width: 100%;
        font-size: 1.15rem;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1.5px solid var(--border);
        background: #fff;
        color: var(--ink);
        font-family: inherit;
      }
      .input:focus, .textarea:focus {
        outline: none;
        border-color: var(--accent);
        box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.15);
      }
      .textarea {
        resize: vertical;
        min-height: 110px;
        line-height: 1.45;
      }

      .segmented {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
      }
      .segmented__option {
        font-size: 1.05rem;
        font-weight: 700;
        padding: 16px 8px;
        border-radius: 12px;
        border: 2px solid var(--border);
        background: #f8fafc;
        color: var(--muted);
        cursor: pointer;
      }
      .segmented__option--active.segmented__option--ok {
        background: var(--ok-bg);
        border-color: var(--ok);
        color: var(--ok);
      }
      .segmented__option--active.segmented__option--danger {
        background: var(--danger-bg);
        border-color: var(--danger);
        color: var(--danger);
      }

      .status-row {
        min-height: 28px;
        display: flex;
        justify-content: center;
      }
      .status-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        font-size: 0.85rem;
        color: var(--muted);
        background: #fff;
        border: 1px solid var(--border);
        padding: 6px 12px;
        border-radius: 999px;
      }
      .spinner {
        width: 12px;
        height: 12px;
        border-radius: 50%;
        border: 2px solid var(--border);
        border-top-color: var(--accent);
        animation: spin 0.8s linear infinite;
      }
      @keyframes spin {
        to { transform: rotate(360deg); }
      }

      .mic-dock {
        position: fixed;
        left: 0;
        right: 0;
        bottom: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 8px;
        padding: 10px 16px calc(18px + env(safe-area-inset-bottom));
        background: linear-gradient(180deg, rgba(238,241,245,0) 0%, #eef1f5 30%);
      }

      .waveform {
        display: flex;
        align-items: center;
        gap: 5px;
        height: 22px;
      }
      .waveform__bar {
        width: 5px;
        height: 22px;
        border-radius: 3px;
        background: var(--accent);
        transform: scaleY(0.08);
        transition: transform 0.05s linear;
      }

      .mic-button {
        width: 84px;
        height: 84px;
        border-radius: 50%;
        border: none;
        background: var(--accent);
        color: #fff;
        display: flex;
        align-items: center;
        justify-content: center;
        box-shadow: 0 6px 18px rgba(37, 99, 235, 0.4);
        cursor: pointer;
      }
      .mic-button:disabled {
        background: #94a3b8;
        box-shadow: none;
        cursor: not-allowed;
      }
      .mic-button--recording {
        background: var(--danger);
        box-shadow: 0 0 0 0 rgba(185, 28, 28, 0.5);
        animation: micPulse 1.4s ease-out infinite;
      }
      @keyframes micPulse {
        0% { box-shadow: 0 0 0 0 rgba(185, 28, 28, 0.45); }
        70% { box-shadow: 0 0 0 22px rgba(185, 28, 28, 0); }
        100% { box-shadow: 0 0 0 0 rgba(185, 28, 28, 0); }
      }

      .mic-label {
        font-size: 0.85rem;
        font-weight: 600;
        color: var(--muted);
      }

      .toasts {
        position: fixed;
        top: env(safe-area-inset-top);
        left: 0;
        right: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding-top: 8px;
        pointer-events: none;
        z-index: 10;
      }
      .toast {
        font-size: 0.8rem;
        font-weight: 600;
        padding: 6px 14px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.85);
        color: #fff;
        animation: toastIn 0.2s ease;
      }
      .toast--error {
        background: rgba(185, 28, 28, 0.92);
      }
      .toast--success {
        background: rgba(21, 128, 61, 0.92);
      }
      @keyframes toastIn {
        from { opacity: 0; transform: translateY(-6px); }
        to { opacity: 1; transform: translateY(0); }
      }

      @media (min-width: 640px) {
        .mic-dock { position: sticky; }
      }
    `}</style>
  );
}
