import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {configPath, loadConfig, readSavedConfig} from './config.mjs';
import {modelFiles} from './model-files.mjs';
import {doctor} from './core.mjs';
import {RecommendedModels} from './recommended-models.mjs';
import {run} from './process.mjs';
import {VIDEO_ANALYSIS_MODES} from './video-capabilities.mjs';

const whisperFiles = ['model.bin', 'config.json', 'tokenizer.json'];
const afNextFiles = ['model.safetensors', 'config.json', 'processor_config.json', 'tokenizer.json'];

export async function scanModels(folder) {
  const names = new Set([...whisperFiles, ...afNextFiles]);
  const {files, warnings} = await modelFiles(folder, names);
  const afNext = [];
  for (const file of files.get('model.safetensors')?.values() || []) {
    if (file.bytes < 10 * 1024 ** 3) continue;
    const dir = path.dirname(file.path);
    const cfgFile = files.get('config.json')?.get(path.join(dir, 'config.json'));
    if (!cfgFile || cfgFile.bytes > 4 * 1024 ** 2 ||
        !files.get('processor_config.json')?.has(path.join(dir, 'processor_config.json')) ||
        !files.get('tokenizer.json')?.has(path.join(dir, 'tokenizer.json'))) continue;
    try {
      const metadata = JSON.parse(await fs.readFile(cfgFile.path, 'utf8'));
      const archs = Array.isArray(metadata.architectures) ? metadata.architectures : [];
      if (archs.includes('MusicFlamingoForConditionalGeneration') || metadata.model_type === 'music_flamingo') {
        afNext.push(dir);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ENOENT','EACCES','EPERM'].includes(error.code)) throw error;
    }
  }

  const whisper = [];
  for (const file of files.get('model.bin')?.values() || []) {
    if (file.bytes < 50 * 1024 ** 2) continue;
    const dir = path.dirname(file.path);
    const config = files.get('config.json')?.get(path.join(dir, 'config.json'));
    if (!config || config.bytes > 4 * 1024 ** 2 ||
        !files.get('tokenizer.json')?.has(path.join(dir, 'tokenizer.json'))) continue;
    try {
      const metadata = JSON.parse(await fs.readFile(config.path, 'utf8'));
      if ('suppress_ids' in metadata || 'lang_ids' in metadata) whisper.push(dir);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ENOENT','EACCES','EPERM'].includes(error.code)) throw error;
    }
  }

  const paths = afNext.length === 1 ? {af_next_model: afNext[0]} : {};
  const issues = afNext.length === 0 ? ['No Audio Flamingo Next Captioner directory found (expected model.safetensors + config.json + processor_config.json + tokenizer.json).'] : [];
  return {paths, afNext, issues, whisper, warnings};
}

async function saveSettings(change) {
  const file = configPath();
  const next = {...await readSavedConfig(), ...change};
  await fs.mkdir(path.dirname(file), {recursive:true, mode:0o700});
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(next, null, 2) + '\n', {flag:'wx', mode:0o600});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force:true});
  }
}

export function createSetupActions(signal, downloads = new RecommendedModels(
  new URL('./recommended-models.json', import.meta.url), path.join(path.dirname(configPath()), 'recommended-models')
)) {
  let busy = false;
  const handle = async (action, payload = {}) => {
    if (['recommended','recommendedDownload','recommendedCancel'].includes(action)) {
      return downloads.action(action,payload);
    }
    if (action === 'status') {
      const cfg = await loadConfig();
      return {
        models: cfg.models || {},
        whisperModel: cfg.whisperModel || '',
        videoAnalysisMode: cfg.videoAnalysisMode || 'auto',
        ...await doctor(),
      };
    }
    if (action === 'scan') return scanModels(payload.path);
    if (busy) throw Error('Media settings are already being updated.');
    busy = true;
    try {
      if (action === 'saveVideoMode') {
        if (!VIDEO_ANALYSIS_MODES.includes(payload.mode)) {
          throw Error(`Invalid video analysis mode: expected ${VIDEO_ANALYSIS_MODES.join(', ')}.`);
        }
        await saveSettings({videoAnalysisMode: payload.mode});
        return {saved: true, videoAnalysisMode: payload.mode};
      }
      if (action === 'useDownload') {
        const job = downloads.jobs.get(payload.id);
        if (!job || job.status !== 'complete') throw Error('Finish verifying the model download first.');
        const selected = await scanModels(job.directory);
        const cfg = await readSavedConfig();
        if (job.modelId === 'whisper-small' && selected.whisper.length === 1) {
          const whisperModel = selected.whisper[0];
          await saveSettings({whisperModel,...cfg.backend && {backend:{...cfg.backend,whisper_model:whisperModel}}});
        } else if (job.modelId === 'audio-flamingo-next' && selected.afNext.length === 1) {
          const af_next_model = selected.afNext[0];
          const nextModels = {...cfg.models, af_next:{af_next_model}};
          delete nextModels.omni;
          const nextBackend = cfg.backend ? {...cfg.backend, captioner_engine:'af-next', af_next_model} : undefined;
          if (nextBackend) { delete nextBackend.omni_model; delete nextBackend.omni_projector; delete nextBackend.llama_server; }
          await saveSettings({
            models: nextModels,
            ...(nextBackend ? {backend: nextBackend} : {}),
          });
        } else throw Error('The verified model set was not found in the download directory.');
        return {saved:true};
      }
      if (action === 'saveModels') {
        const {afNext, whisper} = await scanModels(payload.folder);
        const change = {};
        const cfg = await readSavedConfig();
        const chosenAfNext = payload.afNext && afNext.includes(payload.afNext)
          ? payload.afNext
          : (payload.useAfNext === true && afNext.length === 1 ? afNext[0] : null);
        if (chosenAfNext) {
          const nextModels = {...cfg.models, af_next:{af_next_model: chosenAfNext}};
          delete nextModels.omni;
          change.models = nextModels;
          if (cfg.backend) {
            const nextBackend = {...cfg.backend, captioner_engine:'af-next', af_next_model: chosenAfNext};
            delete nextBackend.omni_model; delete nextBackend.omni_projector; delete nextBackend.llama_server;
            change.backend = nextBackend;
          }
        }
        if (payload.whisper && whisper.includes(payload.whisper)) {
          change.whisperModel = payload.whisper;
          if (cfg.backend) change.backend = {...(change.backend || cfg.backend), whisper_model:payload.whisper};
        }
        if (!Object.keys(change).length) throw Error('Select a detected model set to save.');
        await saveSettings(change);
        return {saved:true};
      }
      if (action === 'setupDecoder') {
        const file = configPath();
        if ((await readSavedConfig()).backend) throw Error('The existing audio captioner worker needs its current Python environment.');
        const directory = path.join(path.dirname(file), 'runtime');
        await fs.mkdir(directory, {recursive:true, mode:0o700});
        const venv = await fs.mkdtemp(path.join(directory, 'decoder-'));
        const launcher = process.env.DSH_MEDIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
        const python = path.join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        try {
          await run(launcher, [
            fileURLToPath(new URL('../python/setup_decoder.py', import.meta.url)), directory, venv,
            fileURLToPath(new URL('../requirements.txt', import.meta.url)),
          ], {signal,timeout:900000});
          const current = await readSavedConfig();
          if (!current.backend) await saveSettings({python});
          else throw Error('The existing audio captioner worker needs its current Python environment.');
        } catch (error) {
          await fs.rm(venv, {recursive:true, force:true});
          throw error;
        }
        return {installed:true};
      }
      if (action === 'setupAudioCaptioner') {
        const cfg = await readSavedConfig();
        if (cfg.backend) throw Error('An Audio Flamingo Next captioner backend is already configured.');
        const afNextModel = cfg.models?.af_next?.af_next_model;
        const effectivePython = cfg.python || (await loadConfig()).python;
        if (!afNextModel || !cfg.whisperModel || !effectivePython) {
          throw Error('Save the Audio Flamingo Next and Whisper models and install the audio analysis runtime first.');
        }
        for (const file of [path.join(afNextModel,'model.safetensors'), path.join(afNextModel,'config.json'), path.join(cfg.whisperModel,'model.bin')]) {
          await fs.access(file);
        }
        const directory = path.join(path.dirname(configPath()), 'runtime');
        const cacheDir = path.join(directory, 'af-next-cache');
        await fs.mkdir(cacheDir, {recursive:true, mode:0o700});
        const afVenvPython = path.join(directory, 'af-next-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
        let captionerPython = cfg.python || null;
        try {
          await fs.access(afVenvPython);
          captionerPython = afVenvPython;
        } catch {}
        const verifyPython = captionerPython || effectivePython;
        try {
          await run(verifyPython, ['-c', 'from transformers import AutoProcessor, MusicFlamingoForConditionalGeneration; import torch, accelerate, soundfile, librosa, faster_whisper'], {signal, timeout:60000});
        } catch (error) {
          throw Error(`Audio Flamingo Next Python environment (${verifyPython}) is missing required packages (torch, transformers with MusicFlamingoForConditionalGeneration, accelerate, soundfile, librosa, faster-whisper): ${error.message}`);
        }
        await saveSettings({backend:{
          schema:1,
          captioner_engine:'af-next',
          ...(captionerPython ? {captioner_python:captionerPython} : {}),
          af_next_model:afNextModel,
          af_next_window_seconds:30,
          af_next_max_new_tokens:384,
          af_next_repetition_penalty:1.05,
          cacheDirectory:cacheDir,
          whisper_model:cfg.whisperModel,
          gpu:0,
          min_free_vram_mb:16000,
          max_other_app_vram_mb:2048,
          cpu_threads:8,
        }});
        return {installed:true};
      }
      throw Error('Unknown media settings action.');
    } finally { busy = false; }
  };
  handle.dispose = () => downloads.dispose();
  return handle;
}
