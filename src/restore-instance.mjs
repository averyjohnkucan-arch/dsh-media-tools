#!/usr/bin/env node
import {dirname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {configPath, readSavedConfig} from './config.mjs';
import {run} from './process.mjs';
import {RecommendedModels} from './recommended-models.mjs';
import {createSetupActions} from './setup-settings.mjs';

const {values} = parseArgs({options:{'models-root':{type:'string'}, 'models-only':{type:'boolean'}, help:{type:'boolean'}}});
if (values.help) {
  console.log('Usage: node src/restore-instance.mjs [--models-root DIRECTORY] [--models-only]\nRestores Whisper Small and NVIDIA Audio Flamingo Next Captioner. DSH_MEDIA_CONFIG selects the settings file.');
  process.exit(0);
}

const directory = values['models-root'] ? resolve(values['models-root'], 'dsh-media-tools') : join(dirname(configPath()), 'recommended-models');
const downloads = new RecommendedModels(new URL('./recommended-models.json', import.meta.url), directory);
const controller = new AbortController();
const {signal} = controller;
const setup = createSetupActions(signal, downloads);
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
try {
  for (const id of ['whisper-small', 'audio-flamingo-next']) {
    console.error('Downloading or verifying', id, 'in', directory);
    const job = await downloads.acquire(id, signal);
    await setup('useDownload', {id:job.id});
  }
  if (!values['models-only']) {
    const saved = await readSavedConfig();
    if (!saved.python) {
      console.error('Installing the private audio decoder');
      await setup('setupDecoder');
    }
    if (!saved.backend) {
      console.error('Configuring Audio Flamingo Next audio captioner runtime');
      await setup('setupAudioCaptioner');
    }
    const configured = await readSavedConfig();
    await run(configured.python, ['-c','import faster_whisper, numpy, scipy, soundfile'], {signal,timeout:120000});
    const capPy = configured.backend?.captioner_python || configured.python;
    await run(capPy, ['-c','from transformers import AutoProcessor, MusicFlamingoForConditionalGeneration; import torch; print(torch.__version__)'], {signal, timeout:60000});
  }
  const saved = await readSavedConfig();
  console.log(JSON.stringify({config:configPath(), whisper:saved.whisperModel, af_next:saved.models?.af_next,
    runtimesVerified:!values['models-only']}));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await setup.dispose();
}
