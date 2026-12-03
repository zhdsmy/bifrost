import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { localizeKumoLabels } from "../i18n/kumo-labels";
import { KumoLocaleProvider } from "@cloudflare/kumo/utils";
import { Toasty, useKumoToastManager } from "@cloudflare/kumo/components/toast";
import { TooltipProvider } from "@cloudflare/kumo/components/tooltip";
import {
  ALL_JOBS,
  ApiError,
  DEFAULT_UI_CONFIG,
  LOGIN_STATUS_POLL_INTERVAL_MS,
  STATUS_POLL_INTERVAL_MS,
  pollJob,
  readStatusFile,
  readUiConfig,
  refreshStatus,
  saveUiConfig,
  api,
} from "../core/api";
import type {
  JobName, JobProgressState, JobState, MigrateJobData, NetcheckJobData,
  StatusData, UiLang, UiMode, UpdateJobData,
} from "../core/types";
import {
  getKumoTranslations,
  t as translate,
  translateCheck,
  translateError,
  translatePhase,
  translateState,
  type MessageKey,
} from "../i18n";

export type TabId = "overview" | "devices" | "settings" | "core" | "diagnostics";

export interface AppContextValue {
  lang: UiLang;
  mode: UiMode;
  resolvedMode: "dark" | "light";
  overlays: HTMLElement;
  tab: TabId;
  setTab: (tab: TabId) => void;
  status: StatusData | null;
  initializing: boolean;
  uiLoaded: boolean;
  uiLoadError: boolean;
  statusLoadError: string | null;
  uiError: string | null;
  savingUi: boolean;
  jobs: Partial<Record<JobName, JobProgressState>>;
  busy: boolean;
  changeLang: (next: UiLang) => Promise<void>;
  changeMode: (next: UiMode) => Promise<void>;
  reloadStatus: () => Promise<StatusData | null>;
  runJob: <TData = unknown>(
    job: JobName,
    trigger: () => Promise<unknown>,
    options?: {
      onDone?: (finalState: JobState<TData>) => void;
      silent?: boolean;
      suppressLoginFailure?: boolean;
    },
  ) => Promise<JobState<TData> | null>;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  tError: (err: unknown) => string;
  tErrorCode: (code: string, httpStatus?: number) => string;
  tPhase: (phase: string) => string;
  tState: (state: string) => string;
  tCheck: (code: string) => string;
  notify: (opts: { title: string; description?: string; variant?: "success" | "error" | "warning" | "info" | "default" }) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

function resolveSystemMode(): "dark" | "light" {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function AppContextInner({
  themeRoot,
  overlays,
  children,
}: {
  themeRoot: HTMLElement;
  overlays: HTMLElement;
  children: ReactNode;
}) {
  const toastManager = useKumoToastManager();
  const toastManagerRef = useRef(toastManager);
  toastManagerRef.current = toastManager;

  const [lang, setLang] = useState<UiLang>(DEFAULT_UI_CONFIG.lang);
  const [mode, setMode] = useState<UiMode>(DEFAULT_UI_CONFIG.mode);
  const [systemDark, setSystemDark] = useState<boolean>(() => resolveSystemMode() === "dark");
  const [tab, setTab] = useState<TabId>("overview");

  const [uiLoaded, setUiLoaded] = useState(false);
  const [uiSettled, setUiSettled] = useState(false);
  const [uiLoadError, setUiLoadError] = useState(false);
  const [statusSettled, setStatusSettled] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const [status, setStatus] = useState<StatusData | null>(null);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);

  const [uiError, setUiError] = useState<string | null>(null);
  const [savingUi, setSavingUi] = useState(false);
  const [jobs, setJobs] = useState<Partial<Record<JobName, JobProgressState>>>({});

  const langRef = useRef(lang);
  langRef.current = lang;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const stoppingLoginRef = useRef<AbortController | undefined>(undefined);
  const jobAbortRefs = useRef<Partial<Record<JobName, AbortController>>>({});
  const mountedRef = useRef(true);

  const statusInFlightRef = useRef<Promise<StatusData | null> | null>(null);
  const statusQueuedRef = useRef<Promise<StatusData | null> | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    const controllers = jobAbortRefs.current;
    return () => {
      mountedRef.current = false;
      for (const ctrl of Object.values(controllers)) ctrl?.abort();
    };
  }, []);

  // A finished login belongs to the login screen that requested it.
  useEffect(() => {
    if (!status || status.state === "needs_login" || !jobs.login || jobs.login.running) return;
    setJobs((prev) => {
      if (!prev.login || prev.login.running) return prev;
      const { login: _login, ...rest } = prev;
      return rest;
    });
  }, [status?.state, jobs.login]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const resolvedMode: "dark" | "light" = mode === "system" ? (systemDark ? "dark" : "light") : mode;

  useLayoutEffect(() => {
    if (!uiSettled) return;
    themeRoot.dataset.mode = resolvedMode;
    themeRoot.style.colorScheme = resolvedMode;
  }, [themeRoot, resolvedMode, uiSettled]);

  useLayoutEffect(() => localizeKumoLabels(themeRoot, lang), [themeRoot, lang]);

  const t = useCallback(
    (key: MessageKey, vars?: Record<string, string | number>) => translate(lang, key, vars),
    [lang],
  );

  const tErrorCode = useCallback(
    (code: string, httpStatus?: number) => translateError(lang, code, httpStatus),
    [lang],
  );

  const tError = useCallback((err: unknown) => {
    if (err instanceof ApiError) {
      return translateError(langRef.current, err.code, err.httpStatus);
    }
    if (err instanceof Error && err.message) {
      return err.message;
    }
    return translateError(langRef.current, "internal");
  }, []);

  const tPhase = useCallback((phase: string) => translatePhase(lang, phase), [lang]);
  const tState = useCallback((s: string) => translateState(lang, s), [lang]);
  const tCheck = useCallback((code: string) => translateCheck(lang, code), [lang]);

  const notify = useCallback(
    (opts: { title: string; description?: string; variant?: "success" | "error" | "warning" | "info" | "default" }) => {
      toastManagerRef.current.add({
        title: opts.title,
        description: opts.description,
        variant: opts.variant ?? "default",
      });
    },
    [],
  );

  const reloadStatus = useCallback((afterAction = true): Promise<StatusData | null> => {
    if (statusInFlightRef.current) {
      if (!afterAction) return statusInFlightRef.current;
      // Coalesce callers, but make a fresh request after the current one: an
      // action may have committed after the current refresh took its snapshot.
      statusQueuedRef.current ??= statusInFlightRef.current.then(() => {
        statusQueuedRef.current = null;
        return mountedRef.current ? reloadStatus() : null;
      });
      return statusQueuedRef.current;
    }

    const run = refreshStatus()
      .then((next) => {
        if (mountedRef.current) {
          setStatus(next);
          setStatusLoadError(null);
        }
        return next;
      })
      .catch((err) => {
        if (mountedRef.current) setStatusLoadError(tError(err));
        return null;
      })
      .finally(() => { statusInFlightRef.current = null; });
    statusInFlightRef.current = run;
    return run;
  }, [tError]);

  const attachJobPoll = useCallback(
    async <TData = unknown>(
      job: JobName,
      options?: {
        onInitialRead?: () => void;
        onDone?: (finalState: JobState<TData>) => void;
        silent?: boolean;
      },
    ): Promise<JobState<TData> | null> => {
      jobAbortRefs.current[job]?.abort();
      const ctrl = new AbortController();
      jobAbortRefs.current[job] = ctrl;

      let observedRunning = false;
      const restoring = Boolean(options?.onInitialRead);
      try {
        const final = await pollJob<TData>(job, {
          signal: ctrl.signal,
          restoring,
          onUnavailable: (err) => {
            if (ctrl.signal.aborted) return;
            options?.onInitialRead?.();
            if (!options?.silent) notify({ title: tError(err), variant: "error" });
          },
          onUpdate: (state) => {
            if (ctrl.signal.aborted || !state.running) return;
            observedRunning = true;
            setJobs((prev) => ({ ...prev, [job]: state }));
            options?.onInitialRead?.();
          },
        });
        if (ctrl.signal.aborted) return null;
        if (restoring && !observedRunning) {
          const isCheck = job === "update" && (final.data as UpdateJobData).action === "check";
          const hasReport = job === "netcheck" && (final.data as NetcheckJobData).report;
          if (isCheck || hasReport) setJobs((prev) => ({ ...prev, [job]: final }));
          return final;
        }
        if (job === "login" && !final.ok && stoppingLoginRef.current === ctrl) {
          setJobs(({ login: _login, ...rest }) => rest);
        } else {
          setJobs((prev) => ({ ...prev, [job]: final }));
          options?.onDone?.(final);
          const hasExplanation = (job === "login" && final.code === "login_expired") ||
            (job === "migrate" && (final.data as MigrateJobData).rolled_back);
          if (!options?.silent && final.ok === false && final.code && !hasExplanation) {
            notify({ title: translateError(langRef.current, final.code), variant: "error" });
          }
        }
        void reloadStatus();
        return final;
      } catch (err) {
        if (!options?.silent && !ctrl.signal.aborted && !(restoring && err instanceof ApiError && err.httpStatus === 404)) {
          notify({ title: tError(err), variant: "error" });
        }
        if (!ctrl.signal.aborted && err instanceof ApiError && err.code === "job_lost") {
          setJobs(({ [job]: _lost, ...rest }) => rest);
          void reloadStatus();
        }
        return null;
      } finally {
        options?.onInitialRead?.();
        if (jobAbortRefs.current[job] === ctrl) {
          delete jobAbortRefs.current[job];
        }
      }
    },
    [notify, reloadStatus, tError],
  );

  // Initial boot sequence:
  // 1. Read UI config and the cached snapshot.
  // 2. Discover jobs after the snapshot settles so it cannot overwrite a live refresh.
  // 3. Refresh live status via bifrost_status.sh before unlocking mutating controls.
  useEffect(() => {
    const controller = new AbortController();
    let initialSnapshotFound = false;

    const uiTask = readUiConfig(controller.signal)
      .then((cfg) => {
        if (controller.signal.aborted) return;
        setLang(cfg.lang);
        setMode(cfg.mode);
        setUiLoaded(true);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setUiLoadError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setUiSettled(true);
      });

    const snapshotTask = readStatusFile(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        initialSnapshotFound = true;
        setStatus(data);
        setStatusSettled(true);
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
      });

    const jobsTask = snapshotTask.then(() => {
      if (controller.signal.aborted) return;
      return Promise.all(ALL_JOBS.map((job) =>
        new Promise<void>((resolve) => { void attachJobPoll(job, { onInitialRead: resolve }); }),
      ));
    });
    Promise.all([uiTask, jobsTask]).then(async () => {
      if (controller.signal.aborted) return;
      const fresh = await reloadStatus();
      if (controller.signal.aborted) return;
      if (!fresh && !initialSnapshotFound) {
        setStatusLoadError((prev) => prev ?? translateError(langRef.current, "network_error"));
      }
      setStatusSettled(true);
      setInitializing(false);
    });

    return () => controller.abort();
  }, [attachJobPoll, reloadStatus]);

  // Only state-locking jobs block other actions (contract §2: login & netcheck do not hold the state lock).
  const lockingJobRunning = Boolean(
    jobs.daemon?.running || jobs.migrate?.running || jobs.update?.running,
  );
  const loginPolling = status?.state === "needs_login" || jobs.login?.running === true;

  // Single-loop visibility-aware status polling: every 3s (2s while awaiting login), paused when hidden or saving UI prefs.
  useEffect(() => {
    if (initializing || savingUi) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let generation = 0;
    const interval = loginPolling ? LOGIN_STATUS_POLL_INTERVAL_MS : STATUS_POLL_INTERVAL_MS;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const schedule = (gen: number) => {
      if (gen !== generation || document.visibilityState !== "visible") return;
      clearTimer();
      timer = setTimeout(async () => {
        timer = null;
        if (gen !== generation || document.visibilityState !== "visible") return;
        await reloadStatus(false);
        schedule(gen);
      }, interval);
    };

    const onVisibility = () => {
      generation++;
      clearTimer();
      if (document.visibilityState === "visible") {
        const gen = generation;
        void reloadStatus(false).then(() => schedule(gen));
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    schedule(generation);

    return () => {
      generation++;
      clearTimer();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [initializing, savingUi, loginPolling, reloadStatus]);

  const saveUiPref = useCallback(
    async (nextLang: UiLang, nextMode: UiMode) => {
      const prevLang = langRef.current;
      const prevMode = modeRef.current;
      if (nextLang === prevLang && nextMode === prevMode) return;
      if (!uiLoaded || initializing || savingUi) return;

      setUiError(null);
      setSavingUi(true);
      setLang(nextLang);
      setMode(nextMode);
      try {
        await saveUiConfig(nextLang, nextMode);
      } catch (err) {
        if (!mountedRef.current) return;
        setLang(prevLang);
        setMode(prevMode);
        const msg =
          err instanceof ApiError
            ? translateError(prevLang, err.code, err.httpStatus)
            : translateError(prevLang, "internal");
        setUiError(msg);
      } finally {
        if (mountedRef.current) setSavingUi(false);
      }
    },
    [uiLoaded, initializing, savingUi],
  );

  const changeLang = useCallback(
    (next: UiLang) => saveUiPref(next, modeRef.current),
    [saveUiPref],
  );

  const changeMode = useCallback(
    (next: UiMode) => saveUiPref(langRef.current, next),
    [saveUiPref],
  );

  const runJob = useCallback(
    async <TData = unknown>(
      job: JobName,
      trigger: () => Promise<unknown>,
      options?: {
        onDone?: (finalState: JobState<TData>) => void;
        silent?: boolean;
        suppressLoginFailure?: boolean;
      },
    ): Promise<JobState<TData> | null> => {
      const stopping = options?.suppressLoginFailure ? jobAbortRefs.current.login : undefined;
      if (stopping) stoppingLoginRef.current = stopping;
      try {
        // Keep the current watcher if the backend rejects a competing action.
        await trigger();
        if (!mountedRef.current) return null;
        // job_start creates a queued job before acknowledging the action. Keep
        // its controls locked even if the first job-file read fails.
        setJobs((prev) => ({ ...prev, [job]: {
          running: true, phase: "queued", progress: null, ok: null, code: null, data: {},
        } }));
        const final = await attachJobPoll<TData>(job, options);
        if (final?.ok && stopping && jobAbortRefs.current.login === stopping) {
          stopping.abort();
          setJobs(({ login: _login, ...rest }) => rest);
        }
        return final;
      } catch (err) {
        if (!options?.silent) notify({ title: tError(err), variant: "error" });
        return null;
      } finally {
        if (stopping && stoppingLoginRef.current === stopping) stoppingLoginRef.current = undefined;
      }
    },
    [attachJobPoll, notify, tError],
  );

  const autoCheckStartedRef = useRef(false);
  useEffect(() => {
    if (initializing || savingUi || !status || !status.core.check || lockingJobRunning || autoCheckStartedRef.current) return;
    if (document.visibilityState !== "visible") return;
    const checked = status.core.check?.checked ?? 0;
    if (checked > 0 && Math.floor(Date.now() / 1000) - checked <= 86_400) return;
    autoCheckStartedRef.current = true;
    void runJob<UpdateJobData>("update", () => api.coreCheck(), { silent: true });
  }, [initializing, savingUi, status, lockingJobRunning, runJob]);

  const busy = initializing || savingUi || lockingJobRunning;

  const value = useMemo<AppContextValue>(
    () => ({
      lang,
      mode,
      resolvedMode,
      overlays,
      tab,
      setTab,
      status,
      initializing,
      uiLoaded,
      uiLoadError,
      statusLoadError,
      uiError,
      savingUi,
      jobs,
      busy,
      changeLang,
      changeMode,
      reloadStatus,
      runJob,
      t,
      tError,
      tErrorCode,
      tPhase,
      tState,
      tCheck,
      notify,
    }),
    [
      lang,
      mode,
      resolvedMode,
      overlays,
      tab,
      status,
      initializing,
      uiLoaded,
      uiLoadError,
      statusLoadError,
      uiError,
      savingUi,
      jobs,
      busy,
      changeLang,
      changeMode,
      reloadStatus,
      runJob,
      t,
      tError,
      tErrorCode,
      tPhase,
      tState,
      tCheck,
      notify,
    ],
  );

  // Do not paint until UI preferences and initial status read settle.
  if (!uiSettled || !statusSettled) return null;

  return (
    <KumoLocaleProvider translations={getKumoTranslations(lang)}>
      <TooltipProvider>
        <AppContext.Provider value={value}>{children}</AppContext.Provider>
      </TooltipProvider>
    </KumoLocaleProvider>
  );
}

export function AppProvider({
  themeRoot,
  overlays,
  children,
}: {
  themeRoot: HTMLElement;
  overlays: HTMLElement;
  children: ReactNode;
}) {
  return (
    <Toasty container={overlays}>
      <AppContextInner themeRoot={themeRoot} overlays={overlays}>
        {children}
      </AppContextInner>
    </Toasty>
  );
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
