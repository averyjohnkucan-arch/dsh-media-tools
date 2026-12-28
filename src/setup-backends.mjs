#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {parseArgs} from 'node:util';
import {loadConfig,configPath} from './config.mjs';

const {values}=parseArgs({options:{'af-next-model':{type:'string'},'whisper-model':{type:'string'},'captioner-python':{type:'string'},'runtime-directory':{type:'string'},help:{type:'boolean'}}});
if(values.help){
  console.log('node src/setup-backends.mjs --af-next-model /path/to/audio-flamingo-next-captioner-hf --whisper-model /path/to/whisper-small [--captioner-python /path/to/venv/bin/python]\n  Configures NVIDIA Audio Flamingo Next Captioner (BF16, 30s windows) + CPU Whisper in ~/.config/dsh-media/config.json.');
  process.exit(0);
}
if(!values['af-next-model'] || !values['whisper-model']){
  throw Error('Provide --af-next-model /path/to/audio-flamingo-next-captioner-hf and --whisper-model /path/to/whisper-small');
}
const config=await loadConfig();
const cache=path.resolve(values['runtime-directory']||path.join(os.homedir(),'.config','dsh-media','runtime','af-next-cache'));
await fs.mkdir(cache,{recursive:true});
const afNextModel=await fs.realpath(values['af-next-model']);
const whisperModel=await fs.realpath(values['whisper-model']);
let saved={};
try{saved=JSON.parse(await fs.readFile(configPath(),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
const captionerPython = values['captioner-python']
  ? path.resolve(values['captioner-python'])
  : (saved.python && path.isAbsolute(saved.python) ? saved.python : null);
if(captionerPython) await fs.access(captionerPython);
for(const file of [path.join(afNextModel,'model.safetensors'), path.join(afNextModel,'config.json'), path.join(whisperModel,'model.bin')]){
  await fs.access(file);
}
const backend={
  schema:1,
  captioner_engine:'af-next',
  ...(captionerPython ? {captioner_python:captionerPython} : {}),
  af_next_model:afNextModel,
  af_next_window_seconds:30,
  af_next_max_new_tokens:384,
  af_next_repetition_penalty:1.05,
  cacheDirectory:cache,
  whisper_model:whisperModel,
  gpu:0,
  min_free_vram_mb:16000,
  max_other_app_vram_mb:2048,
  cpu_threads:8,
};
saved.backend=backend;
saved.whisperModel=whisperModel;
saved.models={...(saved.models||{}), af_next:{af_next_model:afNextModel}};
delete saved.models.omni;
delete saved.localAIV2Root;
await fs.mkdir(path.dirname(configPath()),{recursive:true});
await fs.writeFile(configPath(),JSON.stringify(saved,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify({configured:true,engine:'af-next',mode:'bundled-on-demand',cache,config:configPath()},null,2));
