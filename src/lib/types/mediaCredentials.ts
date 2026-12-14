/**
 * Credential slices for the media handlers: text-to-speech, realtime voice,
 * music and avatar. They sit on `NeurolinkCredentials` next to `stt` and
 * follow the same rule: `credentials.<kind>.<key>` beats the environment
 * variable, per call over instance over env.
 *
 * Each kind has its own slice on purpose. `credentials.openai` configures the
 * OpenAI chat provider and nothing here, exactly as it does not configure
 * `credentials.stt.whisper`: a tenant that hands over a chat key has not
 * agreed to be billed for speech on it. The one shared slice is Replicate:
 * `credentials.music.replicate` / `credentials.avatar.replicate` win, and the
 * top-level `credentials.replicate` (one account token for every Replicate
 * model) is used when they are absent.
 *
 * Merging, per call over instance, happens one level down, as for `stt`: a
 * call's `credentials.tts.openai` replaces the instance's `tts.openai` whole
 * (so it names its own `baseURL` if it needs one), while the instance's other
 * `tts` slices stay.
 *
 * Under `strictCredentials` a media provider is usable only when its slice
 * was supplied; the environment key is never read, and the missing slice is
 * the `MISSING_CREDENTIAL` error before any request.
 *
 * Image generation has no slice here: image providers are ordinary providers
 * and read their own top-level slice (`credentials.stability`,
 * `credentials.ideogram`, `credentials.recraft`, `credentials.openai`, ...).
 */

/** The common shape: a key and, optionally, where to send it. */
export type MediaCredentialSlice = { apiKey?: string; baseURL?: string };

/** A Replicate account: either spelling of the token and base URL. */
export type MediaReplicateCredentialSlice = {
  apiToken?: string;
  baseUrl?: string;
  apiKey?: string;
  baseURL?: string;
};

/** Credential slices for TTS handlers; `credentials.tts.<key>`. */
export type TTSCredentials = {
  /** `openai-tts`. */
  openai?: MediaCredentialSlice;
  /** `elevenlabs` / `elevenlabs-tts`. */
  elevenlabs?: MediaCredentialSlice;
  /** `azure-tts`: a Speech resource key and its region. */
  azure?: { apiKey?: string; region?: string };
  /** `fish-audio`. */
  fishAudio?: MediaCredentialSlice;
  /** `sixtydb`. */
  sixtydb?: MediaCredentialSlice;
  /** `cartesia`. */
  cartesia?: MediaCredentialSlice;
  /**
   * `google-ai` / `vertex` (Google Cloud Text-to-Speech): a service-account
   * key, as its JSON text or as a path to the key file.
   */
  google?: { serviceAccountKey?: string; credentialsPath?: string };
};

/** Credential slices for realtime voice handlers; `credentials.realtime.<key>`. */
export type RealtimeCredentials = {
  /** `openai-realtime`. `baseURL` is the WebSocket endpoint. */
  openai?: MediaCredentialSlice;
  /** `gemini-live`. `baseURL` is the WebSocket endpoint. */
  gemini?: MediaCredentialSlice;
};

/** Credential slices for music handlers; `credentials.music.<key>`. */
export type MusicCredentials = {
  beatoven?: MediaCredentialSlice;
  /** `elevenlabs-music` / `elevenlabs-sound`. */
  elevenlabs?: MediaCredentialSlice;
  /** `lyria` through AI Studio. The Vertex route takes no per-call key. */
  lyria?: MediaCredentialSlice;
  /** `replicate` / `musicgen`; falls back to top-level `credentials.replicate`. */
  replicate?: MediaReplicateCredentialSlice;
};

/** Credential slices for avatar handlers; `credentials.avatar.<key>`. */
export type AvatarCredentials = {
  /** `d-id`. */
  did?: MediaCredentialSlice;
  heygen?: MediaCredentialSlice;
  /** `replicate` / `musetalk`; falls back to top-level `credentials.replicate`. */
  replicate?: MediaReplicateCredentialSlice;
};

/**
 * What the media processors read off a credentials object. Declared
 * structurally, like `STTCredentialsCarrier`, so the media types do not have
 * to import `NeurolinkCredentials`; a `NeurolinkCredentials` value satisfies
 * it.
 */
export type MediaCredentialsCarrier = {
  tts?: TTSCredentials;
  realtime?: RealtimeCredentials;
  music?: MusicCredentials;
  avatar?: AvatarCredentials;
  replicate?: MediaReplicateCredentialSlice;
};

/** The media kinds that take a credential slice. */
export type MediaCredentialKind = "tts" | "realtime" | "music" | "avatar";

/**
 * How one media provider is built from the caller's credentials: which slice
 * it reads, which of its fields strict mode requires, and the constructor.
 */
export type MediaCredentialFactory<THandler> = {
  /** Key under `credentials.<kind>`. */
  sliceKey: string;
  /**
   * Field sets that satisfy strict mode; any one fully present is enough.
   * Defaults to `[["apiKey"]]`.
   */
  required?: readonly (readonly string[])[];
  create: (slice: Record<string, unknown> | undefined) => THandler;
};
