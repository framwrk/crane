import { AlertCircle, ChevronRight, Eye, EyeOff, FileKey, Fingerprint, Info, KeyRound, Lock } from "lucide-react";
import { COLOR_LABELS, LABEL_COLOR_CLASSES } from "@shared/favorite/favorite.constants";
import type { ColorLabel, Favorite, FavoriteInput, FavoriteSecret } from "@shared/favorite/favorite.types";
import type { ConnectProfile, ConnectionProtocol } from "@shared/sftp/sftp.types";
import { type PaneId, dismissConnectionToast, getState, pushToast, useAppState } from "@/store/pane.store";
import { S3_PRESETS, findS3Preset, presetEndpoint } from "@shared/s3/s3-presets";
import { SSH_AUTH_EXHAUSTED_CODE, SSH_AUTH_EXHAUSTED_MESSAGE } from "@shared/sftp/sftp-errors";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cancelConnection, connectRemote, isCancelledConnection } from "@/store/sftp.store";
import { connectWithFavoriteSave, saveFavorite } from "@/store/favorite.store";
import { isSsh, isWebDav, verifiesTls } from "@shared/sftp/sftp.utils";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { LabelColorPicker } from "./LabelColorPicker";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { normalizeHexColor } from "@shared/favorite/favorite.utils";
import { s3ProviderChanged } from "./connect-form.utils";

const PROTOCOLS: Record<ConnectionProtocol, string> = {
  sftp: "SFTP",
  scp: "SCP",
  ftp: "FTP",
  ftps: "FTPS",
  "ftps-implicit": "FTPS (Implicit)",
  s3: "S3",
  smb: "SMB",
  webdav: "WebDAV",
  webdavs: "WebDAVS",
};

function defaultPort(protocol: ConnectionProtocol): number {
  if (isSsh(protocol)) return 22;
  if (protocol === "s3" || protocol === "webdavs") return 443;
  if (protocol === "webdav") return 80;
  if (protocol === "smb") return 445;
  if (protocol === "ftps-implicit") return 990;
  return 21;
}

function normalizeS3Endpoint(endpoint: string): string {
  if (!endpoint) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`;
}

function endpointHost(endpoint: string): string | null {
  try {
    const url = new URL(normalizeS3Endpoint(endpoint));
    return url.host || null;
  } catch {
    return null;
  }
}

function validateS3Endpoint(endpoint: string): string | null {
  if (!endpoint) return null;
  let url: URL;
  try {
    url = new URL(normalizeS3Endpoint(endpoint));
  } catch {
    return "Endpoint must be a valid URL like s3.example.com";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Endpoint must start with http:// or https://";
  if (url.username || url.password) return "Endpoint can’t include credentials";
  if (url.pathname !== "/" || url.search || url.hash) return "Endpoint can’t include a path, query, or fragment";
  return null;
}

const S3_PROVIDERS: Record<string, string> = {
  custom: "AWS or custom endpoint",
  ...Object.fromEntries(S3_PRESETS.map((preset) => [preset.id, preset.label])),
};

function ProtocolSelect({
  protocol,
  onProtocolChange,
  endpoint = false,
}: {
  protocol: ConnectionProtocol;
  onProtocolChange: (protocol: ConnectionProtocol) => void;
  endpoint?: boolean;
}): React.JSX.Element {
  return (
    <Select
      items={PROTOCOLS}
      value={protocol}
      onValueChange={(value) => {
        if (value) onProtocolChange(value as ConnectionProtocol);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label="Connection protocol"
        className={cn(
          endpoint
            ? "hover:bg-fill-hover h-8 min-w-[76px] gap-0.5 rounded-none border-0 bg-transparent px-2.5 py-0 text-[13px] font-medium shadow-none focus-visible:ring-0 data-[size=sm]:h-8 [&>svg]:size-3"
            : "h-7 w-36 text-[13px] data-[size=sm]:h-7",
        )}
      >
        {endpoint ? PROTOCOLS[protocol] : <SelectValue />}
      </SelectTrigger>
      <SelectContent
        align="start"
        alignItemWithTrigger={false}
        className="w-auto min-w-[92px] p-1"
      >
        {Object.entries(PROTOCOLS).map(([value, label]) => (
          <SelectItem
            key={value}
            value={value}
            className="py-1 text-xs"
          >
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Row({
  label,
  hint,
  children,
  layout = "aligned",
  group = false,
  className,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  layout?: "aligned" | "stacked";
  group?: boolean;
  className?: string;
}): React.JSX.Element {
  const labelId = useId();
  const classes = cn(
    layout === "stacked" ? "flex min-w-0 flex-col gap-1.5" : "grid grid-cols-[7.5rem_1fr] items-center gap-3",
    className,
  );
  const content = (
    <>
      <span
        id={group ? labelId : undefined}
        className={cn(
          "text-muted-foreground flex items-center gap-1 text-[11px] leading-[14px] font-medium",
          layout === "aligned" && "justify-end text-right",
        )}
      >
        {label}
        {hint && (
          <Tooltip>
            <TooltipTrigger
              type="button"
              delay={200}
              aria-label={`About ${label}`}
              className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-3.5 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2"
            >
              <Info className="size-3" />
            </TooltipTrigger>
            <TooltipContent
              side="top"
              className="max-w-64 text-left leading-relaxed"
            >
              {hint}
            </TooltipContent>
          </Tooltip>
        )}
      </span>
      {children}
    </>
  );
  return group ? (
    <div
      role="group"
      aria-labelledby={labelId}
      className={classes}
    >
      {content}
    </div>
  ) : (
    <label className={classes}>{content}</label>
  );
}

const inputCls = "h-7 text-[13px]";
const optionSpan = "col-span-2 @max-[260px]:col-span-1";

interface FormError {
  title: string;
  detail?: string;
  field?: "password" | "passphrase";
}

/**
 * Server fields shared by the connection dialog and Edit Favorite.
 * `editing` switches it from connecting to saving; `prefill` only seeds it.
 */
export function ConnectForm({
  editing,
  creating = false,
  prefill,
  defaultConcurrency,
  defaultKeepaliveSeconds,
  autoFocus,
  onClose,
  targetPane = "right",
}: {
  editing: Favorite | null;
  /** New-favorite mode: test the connection, then save without connecting a pane. */
  creating?: boolean;
  prefill: Favorite | null;
  defaultConcurrency: number;
  defaultKeepaliveSeconds: number;
  /** Whether the form takes focus on mount. */
  autoFocus: boolean;
  /** Omitted where there is nothing to dismiss the form back to. */
  onClose?: () => void;
  /** Workspace pane a new connection replaces. */
  targetPane?: PaneId;
}): React.JSX.Element {
  const seed = editing ?? prefill;
  const seedS3 = seed?.protocol === "s3" ? seed : null;
  const initialProtocol = seed?.protocol ?? "sftp";
  const [protocol, setProtocol] = useState<ConnectionProtocol>(initialProtocol);
  const usesTls = verifiesTls(protocol);
  const [name, setName] = useState(seed?.name ?? "");
  const [server, setServer] = useState(seed?.host ?? "");
  const [port, setPort] = useState(String(seed?.port ?? defaultPort(initialProtocol)));
  const portTouched = useRef(seed ? seed.port !== defaultPort(initialProtocol) : false);
  const [username, setUsername] = useState(seed?.username ?? "");
  const [authMethod, setAuthMethod] = useState<"password" | "key" | "agent" | "s3">(
    initialProtocol === "s3" ? "s3" : isSsh(initialProtocol) ? (seed?.authMethod ?? "password") : "password",
  );
  const [password, setPassword] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [keyPath, setKeyPath] = useState(seed?.privateKeyPath ?? "");
  const [passphrase, setPassphrase] = useState("");
  const [s3Preset, setS3Preset] = useState(seedS3?.s3Preset ?? "");
  const seedPreset = findS3Preset(seedS3?.s3Preset);
  const [s3Endpoint, setS3Endpoint] = useState(seedS3?.s3Endpoint ?? "");
  // A fixed-region preset always shows its own region, whatever was stored.
  const [s3Region, setS3Region] = useState(seedPreset?.fixedRegion ?? seedS3?.s3Region ?? "us-east-1");
  const [s3Bucket, setS3Bucket] = useState(seedS3?.s3Bucket ?? "");
  const [s3ForcePathStyle, setS3ForcePathStyle] = useState(
    Boolean(seedPreset?.pathStyleOnly) || (seedS3?.s3ForcePathStyle ?? Boolean(seedS3?.s3Endpoint)),
  );
  const pathStyleTouched = useRef(seedS3?.s3ForcePathStyle !== undefined);
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [sessionToken, setSessionToken] = useState("");
  const [smbShare, setSmbShare] = useState(seed?.protocol === "smb" ? (seed.smbShare ?? "") : "");
  const [smbDomain, setSmbDomain] = useState(seed?.protocol === "smb" ? (seed.smbDomain ?? "") : "");
  const [webdavRoot, setWebdavRoot] = useState(seed && isWebDav(seed.protocol) ? (seed.webdavRoot ?? "") : "");
  const [remotePathField, setRemotePathField] = useState(seed?.remotePath ?? "");
  const [localPathField, setLocalPathField] = useState(seed?.localPath ?? "");
  const [note, setNote] = useState(seed?.note ?? "");
  const [hiddenFromAgents, setHiddenFromAgents] = useState(editing?.hiddenFromAgents === true);
  const [colorLabel, setColorLabel] = useState<ColorLabel>(seed?.colorLabel ?? "none");
  const [customColor, setCustomColor] = useState<string | null>(seed?.customColor ?? null);
  // Picking a colour on the custom swatch selects it at once; if the picker is
  // closed with no change, the previous selection comes back (spec 7).
  const [customPickFrom, setCustomPickFrom] = useState<ColorLabel | null>(null);
  // Captured when the picker opens, so the first-time start colour is the
  // selected preset rather than the "custom" label it becomes.
  const [customStartHex, setCustomStartHex] = useState("#0a84ff");
  const [customPickerOpen, setCustomPickerOpen] = useState(false);
  const [showOptions, setShowOptions] = useState(false);
  const [keepalive, setKeepalive] = useState(String(defaultKeepaliveSeconds));
  const [compression, setCompression] = useState(false);
  const [tlsRejectUnauthorized, setTlsRejectUnauthorized] = useState(seed?.tlsRejectUnauthorized ?? true);
  const [concurrency, setConcurrency] = useState(String(defaultConcurrency));
  const [addToFavorites, setAddToFavorites] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);
  const [errorFocusToken, setErrorFocusToken] = useState(0);
  const [failedProfileKey, setFailedProfileKey] = useState<string | null>(null);
  const connecting = useAppState().connecting;
  const connectionBlocked = !editing && connecting !== null && !busy;
  const isPane = editing === null && !creating;
  const favoriteNameRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (errorFocusToken > 0) errorRef.current?.focus();
  }, [errorFocusToken]);

  function showError(next: FormError): void {
    setError(next);
    setErrorFocusToken((token) => token + 1);
  }
  useEffect(() => {
    if (isPane && addToFavorites) favoriteNameRef.current?.focus();
  }, [addToFavorites, isPane]);

  const savedSecretHintId = useId();
  const preset = findS3Preset(s3Preset);
  const s3RegionValue = preset ? s3Region.trim().toLowerCase() : s3Region.trim();
  // A stored secret belongs to the provider it was saved with.
  const providerChanged = s3ProviderChanged(protocol, editing, seedS3?.s3Preset, s3Preset);
  const hasSavedSecret = Boolean(editing?.secretStored && authMethod === editing.authMethod && !providerChanged);
  const secretPlaceholder = hasSavedSecret ? "••••••••••••••" : "";
  const s3SecretPlaceholder = hasSavedSecret && seedS3 ? "••••••••••••••" : "";
  const s3EndpointValue = preset ? (presetEndpoint(preset, s3RegionValue) ?? "") : s3Endpoint.trim();
  const s3RegionResolved = s3RegionValue || (s3EndpointValue ? "us-east-1" : "");
  const s3EndpointLabel = preset?.label ?? (s3EndpointValue ? (endpointHost(s3EndpointValue) ?? s3EndpointValue) : "AWS");

  function changeProtocol(nextProtocol: ConnectionProtocol): void {
    const currentDefault = defaultPort(protocol);
    if (!portTouched.current || port.trim() === String(currentDefault)) {
      setPort(String(defaultPort(nextProtocol)));
      portTouched.current = false;
    }
    setProtocol(nextProtocol);
    setShowSecret(false);
    if (nextProtocol === "s3") setAuthMethod("s3");
    else if (authMethod === "s3" || !isSsh(nextProtocol)) setAuthMethod("password");
    setError(null);
  }

  function changeAuthMethod(nextMethod: "password" | "key" | "agent"): void {
    setShowSecret(false);
    setAuthMethod(nextMethod);
    setError((previous) => (previous?.field ? { ...previous, field: undefined } : previous));
  }

  function describeError(err: unknown): FormError {
    const message = err instanceof Error && err.message ? err.message : "Connection failed";
    const code = (err as { code?: string } | null)?.code;
    const address = protocol === "s3" ? s3Host() : `${server.trim() || "server"}:${port.trim() || "?"}`;
    const credentialsRejected =
      code === SSH_AUTH_EXHAUSTED_CODE ||
      message === SSH_AUTH_EXHAUSTED_MESSAGE ||
      message === "The connection isn't reachable";
    if (credentialsRejected && isSsh(protocol)) {
      const method = authMethod === "password" ? "password" : authMethod === "key" ? "private key" : "SSH agent";
      const nextStep =
        authMethod === "password"
          ? "Check the password, or choose another authentication method."
          : authMethod === "key"
            ? "Check the key or passphrase, or choose another authentication method."
            : "Check the SSH agent, or choose another authentication method.";
      return {
        title: "The connection isn't reachable with these credentials.",
        detail: `${address} rejected the ${method} for “${username.trim() || "this user"}”. ${nextStep}`,
        ...(authMethod === "password" ? { field: "password" as const } : {}),
      };
    }
    return {
      title: message,
      detail: protocol === "s3" ? address : `${address}${username.trim() ? ` · ${username.trim()}` : ""}`,
    };
  }

  function validate(): string | null {
    if (protocol === "s3") {
      if (preset && !s3RegionValue) return "Region is required";
      if (preset && !s3EndpointValue) return `Enter a ${preset.label} region like ${preset.regionPlaceholder}`;
      if (!s3RegionResolved) return "Region is required";
      if (!s3Bucket.trim()) return "Bucket is required";
      if (!username.trim()) return `${preset?.keyIdLabel ?? "Access key ID"} is required`;
      if (!secretAccessKey && providerChanged && seedS3?.secretStored) {
        return `Re-enter the ${preset?.secretLabel ?? "secret access key"} after changing the provider`;
      }
      if (!secretAccessKey && !(editing && seedS3?.secretStored)) {
        return `${preset?.secretLabel ?? "Secret access key"} is required`;
      }
      const endpointError = validateS3Endpoint(s3EndpointValue);
      if (endpointError) return endpointError;
      return null;
    }
    const portNum = Number.parseInt(port, 10);
    if (!server.trim() || !username.trim()) return "Server and username are required";
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return "Port must be 1–65535";
    if (protocol === "smb" && !smbShare.trim()) return "Share is required";
    if (protocol === "smb" && /[\\/]/.test(smbShare.trim().replace(/^[\\/]+|[\\/]+$/g, ""))) {
      return "Enter only the share name, without slashes";
    }
    if (isWebDav(protocol) && /^[a-z][a-z0-9+.-]*:\/\//i.test(server.trim())) {
      return "Enter only the server name; choose WebDAV or WebDAVS for the scheme";
    }
    if (authMethod === "key" && !keyPath.trim()) return "Choose a private key file";
    if (creating && authMethod === "password" && !password) return "Password is required";
    return null;
  }

  function s3Host(): string {
    return endpointHost(s3EndpointValue) ?? `s3.${s3RegionResolved}.amazonaws.com`;
  }

  function favoriteInput(): FavoriteInput {
    if (protocol === "s3") {
      return {
        ...(editing ? { id: editing.id } : {}),
        name: name.trim() || `${s3Bucket.trim()} (${s3EndpointLabel})`,
        protocol: "s3",
        host: s3Host(),
        port: 443,
        username: username.trim(),
        authMethod: "s3",
        ...(s3EndpointValue ? { s3Endpoint: normalizeS3Endpoint(s3EndpointValue) } : {}),
        s3Region: s3RegionResolved,
        s3Bucket: s3Bucket.trim(),
        s3ForcePathStyle,
        ...(preset ? { s3Preset: preset.id } : {}),
        ...(remotePathField.trim() ? { remotePath: remotePathField.trim() } : {}),
        ...(localPathField.trim() ? { localPath: localPathField.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        colorLabel,
        ...(customColor ? { customColor } : {}),
        hiddenFromAgents,
      };
    }
    return {
      ...(editing ? { id: editing.id } : {}),
      name: name.trim() || `${username.trim()}@${server.trim()}`,
      protocol,
      host: server.trim(),
      port: Number.parseInt(port, 10),
      username: username.trim(),
      authMethod,
      ...(authMethod === "key" && keyPath.trim() ? { privateKeyPath: keyPath.trim() } : {}),
      ...(usesTls ? { tlsRejectUnauthorized } : {}),
      ...(protocol === "smb"
        ? { smbShare: smbShare.trim(), ...(smbDomain.trim() ? { smbDomain: smbDomain.trim() } : {}) }
        : {}),
      ...(isWebDav(protocol) && webdavRoot.trim() ? { webdavRoot: webdavRoot.trim() } : {}),
      ...(remotePathField.trim() ? { remotePath: remotePathField.trim() } : {}),
      ...(localPathField.trim() ? { localPath: localPathField.trim() } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      colorLabel,
      ...(customColor ? { customColor } : {}),
      hiddenFromAgents,
    };
  }

  function enteredSecret(): FavoriteSecret | undefined {
    if (protocol === "s3") {
      if (!secretAccessKey) return undefined;
      return { secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
    }
    const secret = authMethod === "password" ? password : authMethod === "key" ? passphrase : "";
    return secret.length > 0 ? secret : undefined;
  }

  function buildProfile(): ConnectProfile {
    const keepaliveSeconds = Number.parseInt(keepalive, 10);
    return protocol === "s3"
      ? {
          protocol: "s3",
          host: s3Host(),
          port: 443,
          username: username.trim(),
          auth: { method: "s3", secretAccessKey, ...(sessionToken ? { sessionToken } : {}) },
          s3: {
            ...(preset ? { preset: preset.id } : {}),
            ...(s3EndpointValue ? { endpoint: normalizeS3Endpoint(s3EndpointValue) } : {}),
            region: s3RegionResolved,
            bucket: s3Bucket.trim(),
            forcePathStyle: s3ForcePathStyle,
          },
          ...(remotePathField.trim() ? { remotePath: remotePathField.trim() } : {}),
          concurrency: Number.parseInt(concurrency, 10) || defaultConcurrency,
        }
      : {
          protocol,
          host: server.trim(),
          port: Number.parseInt(port, 10),
          username: username.trim(),
          auth:
            authMethod === "password"
              ? { method: "password", password }
              : authMethod === "key"
                ? { method: "key", keyPath: keyPath.trim(), ...(passphrase ? { passphrase } : {}) }
                : { method: "agent" },
          ...(remotePathField.trim() ? { remotePath: remotePathField.trim() } : {}),
          keepaliveIntervalMs:
            Math.max(0, Number.isFinite(keepaliveSeconds) ? keepaliveSeconds : defaultKeepaliveSeconds) * 1000,
          compression,
          ...(usesTls ? { tlsRejectUnauthorized } : {}),
          ...(protocol === "smb"
            ? { smb: { share: smbShare.trim(), ...(smbDomain.trim() ? { domain: smbDomain.trim() } : {}) } }
            : {}),
          ...(isWebDav(protocol) && webdavRoot.trim() ? { webdav: { root: webdavRoot.trim() } } : {}),
          concurrency: Number.parseInt(concurrency, 10) || defaultConcurrency,
        };
  }

  async function doConnect(): Promise<void> {
    const pending = getState().connecting;
    if (pending) {
      showError({ title: `Connecting to ${pending.label} — wait for it to finish` });
      return;
    }
    const invalid = validate();
    if (invalid) {
      showError({ title: invalid });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const opening = connectWithFavoriteSave(
        targetPane,
        () =>
          connectRemote(buildProfile(), targetPane === "right" ? localPathField.trim() || undefined : undefined, targetPane),
        addToFavorites ? () => saveFavorite(favoriteInput(), enteredSecret()) : null,
      );
      dismissConnectionToast();
      await opening;
    } catch (err) {
      setBusy(false);
      if (!isCancelledConnection(err)) showError(describeError(err));
    }
  }

  async function doSaveFavorite(): Promise<void> {
    const invalid = validate();
    if (invalid) {
      showError({ title: invalid });
      return;
    }
    const profileKey = creating ? JSON.stringify(buildProfile()) : null;
    const testing = creating && profileKey !== failedProfileKey;
    setBusy(true);
    setError(null);
    try {
      if (testing) {
        try {
          await window.crane.favorites.test(buildProfile());
        } catch (err) {
          if (!mounted.current) return;
          setBusy(false);
          setFailedProfileKey(profileKey);
          showError(describeError(err));
          return;
        }
        if (!mounted.current) return;
        setFailedProfileKey(null);
      }
      const saved = await saveFavorite(favoriteInput(), enteredSecret());
      if (!mounted.current) return;
      if (saved) {
        pushToast(creating ? `Added “${saved.name}” to Favorites` : "Favorite saved", "info");
        onClose?.();
      } else {
        setBusy(false);
      }
    } catch (err) {
      if (!mounted.current) return;
      setBusy(false);
      showError({ title: (err as Error).message });
    }
  }

  const saveAnyway = creating && failedProfileKey !== null && failedProfileKey === JSON.stringify(buildProfile());
  const fieldLayout = "stacked" as const;
  const fieldInputCls = inputCls;
  const authPicker = isSsh(protocol) ? (
    <div
      className="bg-fill grid h-7 grid-cols-3 rounded-full p-0.5"
      role="group"
      aria-label="Authentication method"
    >
      {(
        [
          ["password", "Password", KeyRound],
          ["key", "Private Key", FileKey],
          ["agent", "SSH Agent", Lock],
        ] as const
      ).map(([method, label, Icon]) => (
        <button
          key={method}
          type="button"
          className={cn(
            "flex h-6 items-center justify-center gap-1.5 rounded-full text-[13px] font-medium transition-colors duration-[120ms]",
            authMethod === method
              ? "bg-raised text-foreground shadow-[0_0.5px_1px_rgb(0_0_0/0.2)] dark:bg-white/[0.12]"
              : "text-text-secondary hover:text-foreground",
          )}
          aria-pressed={authMethod === method}
          onClick={() => changeAuthMethod(method)}
        >
          <Icon className="size-3.5 shrink-0" />
          <span className="truncate">{label}</span>
        </button>
      ))}
    </div>
  ) : null;

  const endpointRow = (
    <div
      className="border-hairline-strong bg-fill focus-within:border-ring focus-within:ring-ring/55 flex h-8 items-center rounded-[8px] border-[0.5px] transition-[border-color,box-shadow] duration-[120ms] focus-within:ring-[3px]"
      role="group"
      aria-label="Server endpoint"
    >
      <ProtocolSelect
        protocol={protocol}
        onProtocolChange={changeProtocol}
        endpoint
      />
      <span className="bg-hairline-strong h-4 w-px shrink-0" />
      <label className="min-w-0 flex-1">
        <span className="sr-only">Server</span>
        <input
          className="text-foreground placeholder:text-text-tertiary h-8 w-full min-w-0 bg-transparent px-2.5 text-[13px] outline-none"
          aria-label="Server"
          value={server}
          onChange={(e) => setServer(e.target.value)}
          placeholder="server.example.com"
          spellCheck={false}
          autoFocus={isPane && autoFocus && !seed}
        />
      </label>
      <span className="bg-hairline-strong h-4 w-px shrink-0" />
      <label className="flex min-w-[56px] items-center gap-0.5 pr-2.5 pl-2">
        <span className="sr-only">Port</span>
        <span className="text-text-tertiary font-mono text-[12px]">:</span>
        <input
          className="text-foreground h-8 w-11 min-w-0 bg-transparent text-right font-mono text-[12px] tabular-nums outline-none"
          aria-label="Port"
          value={port}
          onChange={(e) => {
            portTouched.current = true;
            setPort(e.target.value);
          }}
          spellCheck={false}
        />
      </label>
    </div>
  );

  const credentialsFields = (
    <div className="crane-credentials-grid grid grid-cols-2 gap-3 @max-[260px]:grid-cols-1">
      <Row
        label="Username"
        layout="stacked"
      >
        <Input
          className={fieldInputCls}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          spellCheck={false}
          autoCapitalize="off"
        />
      </Row>
      {authMethod === "agent" ? (
        <Row
          label="SSH Agent"
          layout="stacked"
        >
          <div className="text-text-secondary flex h-7 items-center gap-1.5 text-[12px]">
            <Fingerprint className="size-3.5 shrink-0" />
            <span className="truncate">Uses SSH_AUTH_SOCK (1Password supported)</span>
          </div>
        </Row>
      ) : (
        <Row
          label={authMethod === "password" ? "Password" : "Passphrase"}
          layout="stacked"
        >
          <div className="relative">
            <Input
              className={cn(
                fieldInputCls,
                "aria-invalid:focus-visible:border-ring aria-invalid:focus-visible:ring-ring/55 aria-invalid:focus-visible:ring-offset-background pr-8 aria-invalid:border-transparent aria-invalid:shadow-[inset_0_0_0_1px_var(--danger)] aria-invalid:ring-0 aria-invalid:focus-visible:ring-[3px] aria-invalid:focus-visible:ring-offset-1",
                hasSavedSecret && "placeholder:text-text",
              )}
              aria-label={authMethod === "password" ? "Password" : "Passphrase"}
              aria-describedby={hasSavedSecret ? savedSecretHintId : undefined}
              autoComplete={authMethod === "password" ? "current-password" : "off"}
              type={showSecret ? "text" : "password"}
              value={authMethod === "password" ? password : passphrase}
              onChange={(e) => {
                const field = authMethod === "password" ? "password" : "passphrase";
                if (authMethod === "password") setPassword(e.target.value);
                else setPassphrase(e.target.value);
                if (error?.field === field) setError((previous) => (previous ? { ...previous, field: undefined } : previous));
              }}
              placeholder={authMethod === "key" ? secretPlaceholder || "Optional" : secretPlaceholder}
              aria-invalid={error?.field === (authMethod === "password" ? "password" : "passphrase") ? true : undefined}
              autoFocus={isPane && autoFocus && !!seed}
            />
            {hasSavedSecret && (
              <span
                id={savedSecretHintId}
                className="sr-only"
              >
                {authMethod === "key"
                  ? "A passphrase is saved. Leave blank to keep it, or type a new passphrase."
                  : "A password is saved. Leave blank to keep it, or type a new password."}
              </span>
            )}
            <button
              type="button"
              className="text-text-secondary hover:text-foreground hover:bg-fill-hover focus-visible:ring-ring/60 absolute top-1/2 right-0.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-[5px] transition-colors duration-[120ms] outline-none focus-visible:ring-2"
              aria-label={
                showSecret
                  ? `Hide ${authMethod === "key" ? "passphrase" : "password"}`
                  : `Show ${authMethod === "key" ? "passphrase" : "password"}`
              }
              aria-pressed={showSecret}
              onClick={() => setShowSecret((value) => !value)}
            >
              {showSecret ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
            </button>
          </div>
        </Row>
      )}
    </div>
  );

  const keyRow = authMethod === "key" && (
    <Row
      label="Private key"
      layout="stacked"
    >
      <div className="flex items-center gap-2">
        <Input
          className={fieldInputCls}
          value={keyPath}
          onChange={(e) => setKeyPath(e.target.value)}
          placeholder="~/.ssh/id_ed25519"
          spellCheck={false}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0"
          onClick={() => {
            void window.crane.ui
              .pickFile("Choose Private Key")
              .then((p) => {
                if (p) setKeyPath(p);
              })
              .catch(() => {});
          }}
        >
          Choose…
        </Button>
      </div>
    </Row>
  );

  /** The colour of a preset label, read from the same tokens the swatches use. */
  function presetHex(label: ColorLabel): string {
    const source = label === "none" || label === "custom" ? "blue" : label;
    const preset = getComputedStyle(document.documentElement).getPropertyValue(`--favorite-label-${source}`).trim();
    return normalizeHexColor(preset) ?? "#0a84ff";
  }

  function closeCustomPicker(open: boolean): void {
    setCustomPickerOpen(open);
    if (!open && customPickFrom) {
      setColorLabel(customPickFrom);
      setCustomPickFrom(null);
    }
  }

  function applyCustomColor(hex: string): void {
    setCustomColor(hex);
    setColorLabel("custom");
    setCustomPickFrom(null);
  }

  const customSwatch = (
    <button
      type="button"
      aria-label={customColor ? `Label custom ${customColor}` : "Label custom"}
      aria-pressed={colorLabel === "custom"}
      aria-haspopup="dialog"
      aria-expanded={customPickerOpen}
      className={cn(
        "focus-visible:ring-ring relative size-4 shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
        colorLabel === "custom" && "ring-ring ring-offset-background ring-2 ring-offset-2",
      )}
      onClick={() => {
        // Selecting happens on the click that opens the picker; a click while it
        // is open only closes it (spec 3).
        if (customPickerOpen) return;
        // Only an opening with no colour yet can be reverted, so closing a
        // remembered colour keeps it (spec 3, 9).
        setCustomPickFrom(customColor ? null : colorLabel);
        setCustomStartHex(presetHex(colorLabel));
        setColorLabel("custom");
      }}
    >
      {customColor ? (
        <span
          aria-hidden="true"
          className="absolute inset-0 rounded-full shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.25)]"
          style={{ backgroundColor: customColor }}
        />
      ) : (
        <span
          aria-hidden="true"
          className="label-swatch-rainbow absolute inset-0 rounded-full"
        />
      )}
    </button>
  );

  const swatchPicker = (
    <div className="flex h-7 w-full items-center justify-between gap-1.5 px-0.5">
      {COLOR_LABELS.map((value) =>
        value === "custom" ? (
          <LabelColorPicker
            key={value}
            color={customColor}
            startColor={customStartHex}
            open={customPickerOpen}
            onOpenChange={closeCustomPicker}
            onChange={applyCustomColor}
            trigger={customSwatch}
          />
        ) : (
          <button
            key={value}
            type="button"
            aria-label={`Label ${value}`}
            aria-pressed={colorLabel === value}
            className={cn(
              "focus-visible:ring-ring relative size-4 shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
              value === "none" ? "border-hairline-strong border-[0.5px] bg-transparent" : LABEL_COLOR_CLASSES[value],
              colorLabel === value && "ring-ring ring-offset-background ring-2 ring-offset-2",
            )}
            onClick={() => setColorLabel(value)}
          >
            {value === "none" && (
              <span
                aria-hidden="true"
                className="bg-text-tertiary/70 absolute top-1/2 left-1/2 h-px w-3.5 -translate-x-1/2 -translate-y-1/2 rotate-45"
              />
            )}
          </button>
        ),
      )}
    </div>
  );

  const smbShareRow = (
    <Row
      label="Share"
      hint="Name of the shared folder on the server, e.g. Public. Leave out the server name and slashes."
      layout={fieldLayout}
    >
      <Input
        className={fieldInputCls}
        value={smbShare}
        onChange={(e) => setSmbShare(e.target.value)}
        placeholder="Public"
        spellCheck={false}
      />
    </Row>
  );
  const smbDomainRow = (
    <Row
      label="Domain"
      hint="Windows domain or workgroup. Leave blank for most home and NAS servers."
      layout={fieldLayout}
    >
      <Input
        className={fieldInputCls}
        value={smbDomain}
        onChange={(e) => setSmbDomain(e.target.value)}
        placeholder="Optional"
        spellCheck={false}
      />
    </Row>
  );

  const webdavRootRow = (
    <Row
      label="Server Path"
      hint={
        protocol === "webdav"
          ? "WebDAV folder URL path, e.g. /remote.php/dav/files/alice for Nextcloud. Plain WebDAV sends your password unencrypted; use WebDAVS when the server supports it."
          : "WebDAV folder URL path, e.g. /remote.php/dav/files/alice for Nextcloud. Leave blank for the server root."
      }
      layout={fieldLayout}
    >
      <Input
        className={fieldInputCls}
        value={webdavRoot}
        onChange={(e) => setWebdavRoot(e.target.value)}
        placeholder="Optional, defaults to /"
        spellCheck={false}
      />
    </Row>
  );

  const s3Fields = (
    <>
      <Row
        label="Provider"
        hint="A provider preset fills in the endpoint from the region."
        layout={fieldLayout}
      >
        <Select
          items={S3_PROVIDERS}
          value={s3Preset || "custom"}
          onValueChange={(value) => {
            const next = value && value !== "custom" ? value : "";
            const nextPreset = findS3Preset(next);
            setS3Preset(next);
            setError(null);
            // A fixed region (such as Cloud Storage's "auto") never carries over to another provider.
            const region = preset?.fixedRegion ? "" : s3RegionValue;
            if (next) {
              setSessionToken("");
              // AWS's default region is never a valid provider region.
              setS3Region(nextPreset?.fixedRegion ?? (region === "us-east-1" ? "" : region));
              if (nextPreset?.pathStyleOnly || !pathStyleTouched.current) setS3ForcePathStyle(true);
            } else {
              setS3Region(region || "us-east-1");
              if (!pathStyleTouched.current) setS3ForcePathStyle(Boolean(s3Endpoint.trim()));
            }
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label="S3 provider"
            className="h-8 w-full text-[13px] data-[size=sm]:h-8"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent
            align="start"
            alignItemWithTrigger={false}
            className="w-auto p-1"
          >
            {Object.entries(S3_PROVIDERS).map(([value, label]) => (
              <SelectItem
                key={value}
                value={value}
                className="py-1 text-xs"
              >
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
      {!preset && (
        <Row
          label="Endpoint"
          hint="Hostname of your S3-compatible provider, e.g. s3.example.com. Leave blank for AWS S3."
          layout={fieldLayout}
        >
          <div className="flex flex-col gap-1">
            <Input
              className={fieldInputCls}
              value={s3Endpoint}
              onChange={(e) => {
                const value = e.target.value;
                setS3Endpoint(value);
                // Custom endpoints nearly always need path-style addressing; AWS does not.
                if (value.trim()) setS3ForcePathStyle(true);
                else if (!pathStyleTouched.current) setS3ForcePathStyle(false);
              }}
              placeholder="AWS S3"
              spellCheck={false}
              autoFocus={autoFocus && !seed}
            />
            {/^http:\/\//i.test(s3EndpointValue) && (
              <p
                className="text-destructive text-[11px]"
                role="alert"
              >
                Credentials and data would travel without TLS.
              </p>
            )}
          </div>
        </Row>
      )}
      <Row
        label="Region"
        hint={
          preset?.fixedRegion
            ? `Set by the ${preset.label} preset. Connects to ${s3EndpointValue}.`
            : preset
              ? `Region from your ${preset.label} endpoint, e.g. ${preset.regionPlaceholder}.${s3EndpointValue ? ` Connects to ${s3EndpointValue}.` : ""}`
              : "Required for AWS S3. With a custom endpoint you can leave this blank. us-east-1 is used by default."
        }
        layout={fieldLayout}
      >
        <Input
          className={fieldInputCls}
          value={s3Region}
          readOnly={Boolean(preset?.fixedRegion)}
          onChange={(e) => setS3Region(e.target.value)}
          placeholder={preset?.regionPlaceholder ?? "us-east-1"}
          spellCheck={false}
        />
      </Row>
      <Row
        label="Bucket"
        hint="Name of the existing bucket."
        layout={fieldLayout}
      >
        <Input
          className={fieldInputCls}
          value={s3Bucket}
          onChange={(e) => setS3Bucket(e.target.value)}
          placeholder="my-bucket"
          spellCheck={false}
        />
      </Row>
      <Row
        label={preset?.keyIdLabel ?? "Access Key ID"}
        hint={
          preset
            ? `${preset.keyIdLabel} from your ${preset.label} key.`
            : "Access key ID from your S3 credentials. AWS keys usually start with AKIA."
        }
        layout={fieldLayout}
      >
        <Input
          className={fieldInputCls}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder={preset ? "" : "AKIA…"}
          spellCheck={false}
          autoCapitalize="off"
        />
      </Row>
      <Row
        label={preset?.secretLabel ?? "Secret Access Key"}
        hint={
          preset
            ? `${preset.secretLabel} shown once when you created the key.`
            : "Secret access key that pairs with the access key ID."
        }
        layout={fieldLayout}
      >
        <Input
          className={cn(fieldInputCls, hasSavedSecret && seedS3 && "placeholder:text-text")}
          type="password"
          value={secretAccessKey}
          onChange={(e) => setSecretAccessKey(e.target.value)}
          placeholder={s3SecretPlaceholder}
          aria-describedby={hasSavedSecret && seedS3 ? savedSecretHintId : undefined}
          autoFocus={isPane && autoFocus && !!seed}
        />
        {hasSavedSecret && seedS3 && (
          <span
            id={savedSecretHintId}
            className="sr-only"
          >
            A secret access key is saved. Leave blank to keep it, or type a new secret access key.
          </span>
        )}
      </Row>
      {!preset && (
        <Row
          label="Session Token"
          hint="Optional token for temporary credentials. Leave blank when using long-lived access keys."
          layout={fieldLayout}
        >
          <Input
            className={fieldInputCls}
            type="password"
            value={sessionToken}
            onChange={(e) => setSessionToken(e.target.value)}
            placeholder="Optional"
          />
        </Row>
      )}
    </>
  );

  return (
    <form
      className="crane-connect-form flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (editing || creating) void doSaveFavorite();
        else void doConnect();
      }}
    >
      <fieldset
        disabled={busy}
        className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0 [&_*:disabled]:!opacity-100"
      >
        {!isPane && (
          <Row
            label="Name"
            layout="stacked"
          >
            <Input
              className={fieldInputCls}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={
                protocol === "s3" ? `${s3Bucket || "bucket"} (${s3EndpointLabel})` : `${username || "user"}@${server || "host"}`
              }
              autoFocus={autoFocus && !isPane}
            />
          </Row>
        )}

        {protocol === "s3" ? (
          <>
            <Row
              label="Protocol"
              layout="stacked"
            >
              <ProtocolSelect
                protocol={protocol}
                onProtocolChange={changeProtocol}
              />
            </Row>
            {s3Fields}
          </>
        ) : (
          <>
            {endpointRow}
            {authPicker}
            {credentialsFields}
            {protocol === "smb" && (
              <div className="grid grid-cols-2 gap-3 @max-[260px]:grid-cols-1">
                {smbShareRow}
                {smbDomainRow}
              </div>
            )}
            {isWebDav(protocol) && webdavRootRow}
            {keyRow}
          </>
        )}

        <button
          type="button"
          className="text-foreground hover:bg-fill-hover focus-visible:ring-ring/55 mt-1 -ml-2 flex h-7 w-fit items-center gap-1.5 rounded-[8px] px-2 text-left text-[13px] font-medium transition-colors duration-[120ms] outline-none focus-visible:ring-2"
          aria-label="Connection options"
          aria-expanded={showOptions}
          onClick={() => setShowOptions((value) => !value)}
        >
          <ChevronRight
            className={cn(
              "text-text-secondary ease-onscreen size-3 transition-transform duration-[150ms]",
              showOptions && "rotate-90",
            )}
          />
          <span>Connection options</span>
        </button>

        {showOptions && (
          <div className="crane-options-grid grid grid-cols-2 gap-3 @max-[260px]:grid-cols-1">
            <Row
              label={protocol === "s3" ? "Prefix" : "Remote path"}
              hint={
                protocol === "s3"
                  ? "Optional key prefix to open as the pane's root. Leave blank to start at the bucket root."
                  : undefined
              }
              layout="stacked"
            >
              <Input
                className={fieldInputCls}
                value={remotePathField}
                onChange={(e) => setRemotePathField(e.target.value)}
                placeholder={
                  protocol === "s3"
                    ? "Optional starting prefix"
                    : protocol === "smb"
                      ? "Optional, defaults to the share root"
                      : isWebDav(protocol)
                        ? "Optional, defaults to the server path"
                        : "Optional, defaults to home"
                }
                spellCheck={false}
              />
            </Row>
            {protocol === "s3" && !preset?.pathStyleOnly && (
              <Row
                label="Addressing"
                hint="Path-style puts the bucket in the URL path instead of the hostname. Most custom endpoints need this; AWS S3 works either way."
                layout="stacked"
                className={optionSpan}
              >
                <div className="flex items-center gap-2 text-[13px]">
                  <Checkbox
                    aria-label="Path-style addressing"
                    checked={s3ForcePathStyle}
                    onCheckedChange={(checked) => {
                      pathStyleTouched.current = true;
                      setS3ForcePathStyle(checked);
                    }}
                  />
                  <span className="text-text-secondary">Path-style addressing (needed by most custom endpoints)</span>
                </div>
              </Row>
            )}
            {!(isPane && targetPane === "left") && (
              <Row
                label="Local path"
                layout="stacked"
              >
                <Input
                  className={fieldInputCls}
                  value={localPathField}
                  onChange={(e) => setLocalPathField(e.target.value)}
                  placeholder="Optional, opens in the left pane"
                  spellCheck={false}
                />
              </Row>
            )}
            {isSsh(protocol) && (
              <Row
                label="Keepalive (seconds)"
                layout="stacked"
              >
                <Input
                  className={fieldInputCls}
                  value={keepalive}
                  onChange={(e) => setKeepalive(e.target.value)}
                />
              </Row>
            )}
            <Row
              label="Concurrent transfers"
              layout="stacked"
            >
              <Input
                className={fieldInputCls}
                value={concurrency}
                onChange={(e) => setConcurrency(e.target.value)}
              />
            </Row>
            {isSsh(protocol) && (
              <div className="col-span-2 flex h-7 items-center gap-2 @max-[260px]:col-span-1">
                <Switch
                  aria-label="Compress traffic"
                  checked={compression}
                  onCheckedChange={setCompression}
                  className="bg-fill-pressed shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] data-checked:shadow-none"
                />
                <span className="text-foreground text-[13px]">Compress traffic</span>
              </div>
            )}
            {usesTls && (
              <Row
                label="TLS Security"
                layout="stacked"
                className={optionSpan}
              >
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center gap-2 text-[13px]">
                    <Checkbox
                      aria-label="Verify TLS certificate"
                      checked={tlsRejectUnauthorized}
                      onCheckedChange={setTlsRejectUnauthorized}
                    />
                    <span className="text-foreground">Verify TLS certificate</span>
                  </div>
                  {!tlsRejectUnauthorized && (
                    <p
                      className="text-danger-text text-[11px]"
                      role="alert"
                    >
                      Untrusted certificates will be accepted. Use only with a server you trust.
                    </p>
                  )}
                </div>
              </Row>
            )}
          </div>
        )}

        {isPane && addToFavorites && (
          <div
            id="connect-favorite-details"
            className="grid grid-cols-2 gap-3 @max-[260px]:grid-cols-1"
          >
            <Row
              label="Favorite name"
              layout="stacked"
            >
              <Input
                ref={favoriteNameRef}
                className={fieldInputCls}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={`${username || "user"}@${server || "host"}`}
              />
            </Row>
            <Row
              label="Label"
              layout="stacked"
              group
            >
              {swatchPicker}
            </Row>
          </div>
        )}

        {!isPane && (
          <div className="grid gap-3">
            <Row
              label="Note"
              layout="stacked"
            >
              <Input
                className={fieldInputCls}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Optional"
              />
            </Row>
            <Row
              label="Label"
              layout="stacked"
              group
            >
              {swatchPicker}
            </Row>
            <Row
              label="Agents"
              layout="stacked"
            >
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2 text-[13px]">
                  <Checkbox
                    aria-label="Hidden from agents"
                    aria-describedby="favorite-hidden-from-agents-desc"
                    checked={hiddenFromAgents}
                    onCheckedChange={setHiddenFromAgents}
                  />
                  <span className="text-foreground">Hidden from agents</span>
                </div>
                <p
                  id="favorite-hidden-from-agents-desc"
                  className="text-text-secondary text-[11px]"
                >
                  Agents using Agent access can&apos;t see or connect to this favorite, or its bookmarks.
                </p>
              </div>
            </Row>
          </div>
        )}
      </fieldset>

      {error && (
        <div
          ref={errorRef}
          tabIndex={-1}
          className="bg-destructive/10 flex items-start gap-2 rounded-[8px] px-2.5 py-2 text-[12px] leading-4 outline-none"
          role="alert"
        >
          <AlertCircle className="text-danger-text mt-px size-3.5 shrink-0" />
          <div className="min-w-0">
            <p className="text-foreground font-medium">{error.title}</p>
            {error.detail && <p className="text-text-secondary mt-0.5 text-[11px] leading-4">{error.detail}</p>}
          </div>
        </div>
      )}

      <div className="mt-2 flex items-center gap-2">
        {isPane && (
          <div className="mr-auto flex items-center gap-2">
            <Switch
              id="connect-add-favorite"
              aria-label="Save as Favorite"
              aria-expanded={addToFavorites}
              aria-controls="connect-favorite-details"
              checked={addToFavorites}
              disabled={busy}
              onCheckedChange={setAddToFavorites}
              className="bg-fill-pressed shadow-[inset_0_0_0_0.5px_var(--hairline-strong)] data-checked:shadow-none"
            />
            <label
              htmlFor="connect-add-favorite"
              className="text-foreground text-[13px] font-medium"
            >
              Save as Favorite
            </label>
          </div>
        )}
        <div className="ml-auto flex items-center gap-2">
          {onClose && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-3 text-[13px]"
              disabled={busy && !isPane}
              onClick={isPane && busy ? cancelConnection : onClose}
              title={isPane && busy ? "Stop connecting" : undefined}
            >
              {isPane && busy ? "Stop" : "Cancel"}
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            className="h-7 min-w-[88px] text-[13px] disabled:opacity-100"
            disabled={busy || connectionBlocked}
            aria-busy={busy}
            title={connectionBlocked ? "A connection is already opening" : undefined}
          >
            {editing
              ? busy
                ? "Saving…"
                : "Save"
              : creating
                ? saveAnyway
                  ? "Save Anyway"
                  : busy
                    ? "Saving…"
                    : "Save"
                : busy || connectionBlocked
                  ? "Connecting…"
                  : "Connect"}
          </Button>
        </div>
      </div>
    </form>
  );
}
