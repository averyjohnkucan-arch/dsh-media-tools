import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {withMediaLease} from './scheduler.mjs';
import {loadConfig} from './config.mjs';
import path from 'node:path';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {execute} from './core.mjs';
import {definitions, guides} from './definitions.mjs';
import {safeDirectory, selectAttachment, sourceFile} from './files.mjs';
import {resolveActiveModel, resolveVideoCapabilities, selectVideoAnalysisMode} from './video-capabilities.mjs';
import {probeVideoInfo} from './video-analysis.mjs';

const STREAM_SAVE_THRESHOLD = 16 * 1024 * 1024;
async function saveAttachmentFile(attachments, absPath, name, signal) {
  const info = await fs.stat(absPath);
  if (info.size > STREAM_SAVE_THRESHOLD && typeof attachments.saveFileStream === 'function') {
    const stream = createReadStream(absPath);
    try {
      return await attachments.saveFileStream({stream, name, signal});
    } catch {
      stream.destroy();
    }
  }
  const data = await fs.readFile(absPath);
  return attachments.saveFile({data, name});
}
export function installPlugin(ctx, kind, config = {}) {
  const shutdown = new AbortController();
  // Cordis disposes registrations and prompt sections with this plugin scope.
  const active = new Set();
  ctx.effect(() => async () => {
    shutdown.abort(Error('Media plugin disabled'));
    await Promise.allSettled([...active]);
  });
  ctx.systemPrompt.section({name:`dsh-media-${kind}`,order:kind === 'audio' ? 2940 : 2941,interpolate:false,text:guides[kind]});
  for (const definition of definitions.filter(d => d.kind === kind)) {
    ctx.tools.register(defineTool({
      name:definition.name, description:definition.description, parameters:definition.parameters,
      timeoutMs:14400000, isConcurrencySafe:() => false,
      output:{schema:{type:'object',additionalProperties:true},render:(_args,r) => {
        const blocks = [{type:'text',text:JSON.stringify({result:r.result,artifacts:r.artifacts,display_markdown:r.display_markdown})}];
        if (r.native_audio_timeline_text) {
          blocks.push({type:'text',text:r.native_audio_timeline_text});
        }
        if (Array.isArray(r.interleaved_images) && r.interleaved_images.length > 0) {
          for (const item of r.interleaved_images) {
            if (item.text) blocks.push({type:'text',text:item.text});
            blocks.push({type:'image',attachment:item.attachment});
          }
        } else {
          for (const attachment of r.images) blocks.push({type:'image',attachment});
        }
        for (const attachment of r.files) blocks.push({type:'file',attachment});
        return blocks;
      }},
      async execute(args, exec) {
        if (!exec.agent) throw Error('An active conversation is required');
        if (args.source_path && args.attachment_id) throw Error('Choose source_path or attachment_id');
        let signal = exec.signal ? AbortSignal.any([exec.signal,shutdown.signal]) : shutdown.signal;
        const workspace = await fs.realpath(exec.agent.session.header.cwd);
        let staging;
        try {
          const input = {...args};
          if (definition.requiresSource !== false && !input.source_path) {
            const ref = selectAttachment(exec.agent.session.snapshotEvents(), input.attachment_id, kind);
            const root = await safeDirectory(workspace, '.dsh-media');
            staging = await fs.mkdtemp(path.join(root, 'upload-'));
            const source = path.join(staging, 'input' + path.extname(ref.name || '.bin'));
            const file = await fs.open(source, 'wx', 0o600); let bytes = 0;
            try { for await (const chunk of ctx.attachments.readFileStream(ref, signal)) {
              signal.throwIfAborted(); bytes += chunk.length;
              if (bytes > 2 * 1024 ** 3) throw Error('Media exceeds 2 GiB');
              await file.writeFile(chunk);
            }} finally { await file.close(); }
            input.source_path = path.relative(workspace, source);
          }
          const resolved=await loadConfig(config);
          const scheduler=ctx.get('modelScheduler');
          let videoContext;
          let needsVideoAudioGpu = false;
          if (definition.name === 'analyze_video') {
            if (typeof input.question !== 'string' || !input.question.trim() || input.question.length > 12000) {
              throw Error('Provide a video question of at most 12000 characters');
            }
            const activeModel = resolveActiveModel(exec);
            const capabilities = await resolveVideoCapabilities(ctx, activeModel, signal);
            videoContext = {inDsh: true, activeModel, capabilities};
            if (input.use_legacy_backend !== true) {
              selectVideoAnalysisMode({
                requestedMode: input.mode,
                configuredMode: resolved.videoAnalysisMode,
                capabilities,
              });
            }
            if (input.include_audio !== false && resolved.backend) {
              try {
                const absSource = await sourceFile(workspace, input.source_path);
                const quickInfo = await probeVideoInfo(absSource, resolved, signal, workspace);
                needsVideoAudioGpu = Boolean(quickInfo.has_audio);
              } catch {
                needsVideoAudioGpu = false;
              }
            }
          }
          // transcribe_audio is strictly CPU Whisper-only; only listen_audio and audio/legacy analyze_video need GPU lease.
          const gpuOperation = (definition.name === 'listen_audio' && resolved.backend) ||
            (definition.name === 'analyze_video' && resolved.backend && (needsVideoAudioGpu || input.use_legacy_backend === true));
          const pending=withMediaLease(scheduler,gpuOperation?resolved.backend:null,signal,
            ownedSignal=>execute(definition.name,input,{workspace,sessionId:String(exec.agent.session.id),signal:ownedSignal,config,videoContext}));
          active.add(pending);
          let reply;
          try { reply=await pending; } finally { active.delete(pending); }
          const images = [], interleaved_images = [], files = [];
          const emitInlineImages = !(reply.result?.mode === 'universal-frames-audio' && videoContext?.capabilities?.hasImageVision === false);
          let hasInterleaves = false;
          let resultArtifact = null;
          for (const artifact of reply.artifacts) {
            signal.throwIfAborted();
            const absPath = path.join(workspace, artifact.path);
            if (path.basename(artifact.path) === 'result.json') {
              resultArtifact = artifact;
              continue;
            }
            if (artifact.mimeType.startsWith('image/')) {
              if (emitInlineImages) {
                const data = await fs.readFile(absPath);
                const savedImg = await ctx.attachments.saveImage({data,mediaType:artifact.mimeType,name:path.basename(artifact.path)});
                images.push(savedImg);
                if (artifact.interleaveText) hasInterleaves = true;
                interleaved_images.push({text: artifact.interleaveText || null, attachment: savedImg});
              }
            } else {
              const saved = await saveAttachmentFile(ctx.attachments, absPath, path.basename(artifact.path), signal);
              files.push(saved);
              if (artifact.role === 'native_video_clip' && reply.result?.native_video) {
                reply.result.native_video.attachment_id = saved.attachmentId;
              }
            }
          }
          if (resultArtifact) {
            signal.throwIfAborted();
            const resultAbs = path.join(workspace, resultArtifact.path);
            if (reply.result?.native_video?.attachment_id) {
              await fs.writeFile(resultAbs, JSON.stringify(reply.result, null, 2) + '\n');
            }
            const data = await fs.readFile(resultAbs);
            files.push(await ctx.attachments.saveFile({data, name: path.basename(resultArtifact.path)}));
          }
          const cleanArtifacts = reply.artifacts.map(({path: p, mimeType}) => ({path: p, mimeType}));
          return {
            ...reply,
            artifacts: cleanArtifacts,
            images,
            ...(hasInterleaves ? {interleaved_images} : {}),
            ...(reply.native_audio_timeline_text ? {native_audio_timeline_text: reply.native_audio_timeline_text} : {}),
            files,
          };
        } finally { if (staging) await fs.rm(staging,{recursive:true,force:true}); }
      }
    }));
  }
}
