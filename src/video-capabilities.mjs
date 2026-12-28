export const VIDEO_ANALYSIS_MODES = ['auto', 'native', 'universal'];

/**
 * Resolve the active DSH `{ provider, model }` for the current tool execution
 * in a harness-version-agnostic way.
 */
export function resolveActiveModel(exec) {
  const fromModel = exec?.agent?.model?.current?.();
  if (fromModel?.provider && fromModel?.model) {
    return {
      provider: String(fromModel.provider),
      model: String(fromModel.model),
      ...(fromModel.reasoningEffort ? { reasoningEffort: String(fromModel.reasoningEffort) } : {}),
    };
  }
  const fromHeader = exec?.agent?.session?.requestHeader?.()?.config;
  if (fromHeader?.provider && fromHeader?.model) {
    return {
      provider: String(fromHeader.provider),
      model: String(fromHeader.model),
    };
  }
  const events = exec?.agent?.session?.snapshotEvents?.();
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'model/selection' && ev.data?.provider && ev.data?.model) {
        return { provider: String(ev.data.provider), model: String(ev.data.model) };
      }
      const cfg = ev?.type === 'request/header' ? ev.data?.header?.config : null;
      if (cfg?.provider && cfg?.model) {
        return { provider: String(cfg.provider), model: String(cfg.model) };
      }
    }
  }
  return null;
}

/**
 * Inspect whether the active model advertises native GPU video input and/or
 * standard image vision via DSH `llm` metadata and optional provider Cordis
 * capability services (such as `dsh-basalt`'s `ctx.get('basalt')`).
 */
export async function resolveVideoCapabilities(ctx, selection, signal) {
  if (!selection?.provider || !selection?.model) {
    return {
      provider: null,
      model: null,
      hasImageVision: true,
      nativeVideo: {
        supported: false,
        reason: 'No active DSH model selection detected',
      },
    };
  }
  const { provider, model } = selection;
  let hasImageVision = true;
  let llmInfo = null;

  try {
    const llm = ctx?.get?.('llm');
    if (typeof llm?.resolveModelInfo === 'function') {
      llmInfo = await llm.resolveModelInfo(provider, model, signal);
      if (Array.isArray(llmInfo?.inputModalities)) {
        hasImageVision = llmInfo.inputModalities.includes('image');
        if (llmInfo.inputModalities.includes('video')) {
          return {
            provider,
            model,
            hasImageVision,
            nativeVideo: {
              supported: true,
              source: 'llm-modality',
              defaultFps: 2,
              maxFrames: 600,
              maxBytes: 1024 ** 3,
              supportsTimestampOffset: true,
              supportsAudio: false,
              encoder: 'provider-native',
            },
          };
        }
      }
    }
  } catch {
    // Non-fatal: fall through to optional provider capability service.
  }

  try {
    const providerService = ctx?.get?.(provider);
    if (typeof providerService?.getModelCapabilities === 'function') {
      const caps = await providerService.getModelCapabilities(model);
      if (caps && typeof caps === 'object') {
        if (typeof caps.vision === 'boolean' && !llmInfo?.inputModalities) {
          hasImageVision = caps.vision;
        }
        const nv = caps.nativeVideo;
        if (nv && typeof nv === 'object') {
          return {
            provider,
            model,
            hasImageVision,
            nativeVideo: {
              source: `service:${provider}`,
              ...nv,
              supported: Boolean(nv.supported),
            },
          };
        }
      }
    }
  } catch {
    // Non-fatal: fall back to unsupported.
  }

  try {
    const generic = ctx?.get?.('modelCapabilities');
    if (typeof generic?.getModelCapabilities === 'function') {
      const caps = await generic.getModelCapabilities(provider, model);
      if (caps?.nativeVideo && typeof caps.nativeVideo === 'object') {
        if (typeof caps.vision === 'boolean' && !llmInfo?.inputModalities) {
          hasImageVision = caps.vision;
        }
        return {
          provider,
          model,
          hasImageVision,
          nativeVideo: {
            source: 'service:modelCapabilities',
            ...caps.nativeVideo,
            supported: Boolean(caps.nativeVideo.supported),
          },
        };
      }
    }
  } catch {
    // Non-fatal.
  }

  return {
    provider,
    model,
    hasImageVision,
    nativeVideo: {
      supported: false,
      reason: `Model "${provider}/${model}" does not advertise native video input`,
    },
  };
}

/**
 * Select the execution mode ("native" or "universal") given the tool argument,
 * saved user preference, and active model capabilities.
 */
export function selectVideoAnalysisMode({ requestedMode, configuredMode, capabilities } = {}) {
  const effective = requestedMode ?? configuredMode ?? 'auto';
  if (!VIDEO_ANALYSIS_MODES.includes(effective)) {
    throw Error(`Invalid video analysis mode "${effective}": expected one of ${VIDEO_ANALYSIS_MODES.join(', ')}`);
  }
  const nativeSupported = Boolean(capabilities?.nativeVideo?.supported);
  if (effective === 'auto') {
    return nativeSupported ? 'native' : 'universal';
  }
  if (effective === 'native') {
    if (nativeSupported) return 'native';
    const reason = capabilities?.nativeVideo?.reason || 'active model does not advertise native video support';
    throw Error(`Active model does not advertise native video input (${reason}). Use mode="auto" or mode="universal".`);
  }
  return 'universal';
}
