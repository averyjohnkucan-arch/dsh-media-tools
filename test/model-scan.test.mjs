import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, open, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scanModels} from '../src/setup-settings.mjs';

test('Whisper discovery requires Whisper metadata and a tokenizer beside the weights', async t => {
  const root = await mkdtemp(join(tmpdir(),'media-discovery-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dir = join(root,'speech','publisher','small');
  await mkdir(dir,{recursive:true});
  const file = await open(join(dir,'model.bin'),'w');
  await file.truncate(68 * 1024 ** 2);
  await file.close();
  await writeFile(join(dir,'config.json'),'{"suppress_ids":[1,2]}');
  assert.deepEqual((await scanModels(root)).whisper,[]);
  await writeFile(join(dir,'tokenizer.json'),'{}');
  assert.deepEqual((await scanModels(root)).whisper,[dir]);
});

test('Audio Flamingo Next discovery requires MusicFlamingo architecture, processor_config, and tokenizer', async t => {
  const root = await mkdtemp(join(tmpdir(),'afnext-discovery-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const dir = join(root,'audio-flamingo-next-captioner-hf');
  await mkdir(dir,{recursive:true});
  const file = await open(join(dir,'model.safetensors'),'w');
  await file.truncate(11 * 1024 ** 3);
  await file.close();
  await writeFile(join(dir,'config.json'),'{"architectures":["MusicFlamingoForConditionalGeneration"],"model_type":"music_flamingo"}');
  await writeFile(join(dir,'tokenizer.json'),'{}');
  assert.deepEqual((await scanModels(root)).afNext,[]);
  await writeFile(join(dir,'processor_config.json'),'{}');
  const found = await scanModels(root);
  assert.deepEqual(found.afNext,[dir]);
  assert.equal(found.paths.af_next_model,dir);
  assert.deepEqual(found.issues,[]);
});
