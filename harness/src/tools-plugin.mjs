import fs from 'node:fs/promises';
import path from 'node:path';
import {defineTool} from '@deepseek-ai/dsh-tools';
import {pathToFileURL} from 'node:url';
import {createRuntimeTools} from './runtime-tools.mjs';
import {SnapshotStore} from './snapshot-store.mjs';

export const name = 'sweet-tools';
export const inject = ['tools'];

export async function readSkillFile(root, relativePath, options={}) {
  if (!root) throw Error('Skill package is not configured');
  if (relativePath !== 'SKILL.md' && !/^references\/[A-Za-z0-9._/-]+\.md$/.test(relativePath)) {
    throw Error('Only SKILL.md and Markdown references are available');
  }
  const base = await fs.realpath(root);
  const target = await fs.realpath(path.resolve(base, relativePath));
  if (!target.startsWith(base + path.sep)) throw Error('Path escapes the skill package');
  const text = await fs.readFile(target, 'utf8');
  const offset=options.offset??0,limit=options.limit??24000;
  if(!Number.isInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>48000)throw Error('Invalid reference offset/limit');
  const excerpt=text.slice(offset,offset+limit);
  return offset+limit<text.length?`${excerpt}\n\n[Reference continues: ${text.length} total characters; next offset ${offset+limit}]`:excerpt;
}

export async function apply(ctx) {
  ctx.tools.register(defineTool({
    name: 'read_glucose_skill',
    description: 'Read the complete blood-glucose-management SKILL.md or a reference Markdown file named by that skill. Start with SKILL.md. No access to files outside this skill.',
    parameters: {path: {type: 'string', required: true, description: 'SKILL.md or references/<file>.md'},offset:{type:'integer',description:'Character offset, default 0'},limit:{type:'integer',description:'Maximum characters, default 24000, up to 48000'}},
    output: {schema: {type: 'string'}, render: (_args, text) => [{type: 'text', text}]},
    execute: args => readSkillFile(process.env.SWEET_SKILL_ROOT, args.path,args),
  }));
  if(process.env.SWEET_RUNTIME_MODULE){
    const module=await import(pathToFileURL(process.env.SWEET_RUNTIME_MODULE).href);
    const config=JSON.parse(process.env.SWEET_RUNTIME_CONFIG??'{}');
    const instances=new Map();
    const toolsFor=owner=>{
      if(!instances.has(owner)){
        const runtime=module.createRuntime({...config,model:undefined,stateDir:path.join(process.env.DSH_HOME,'sweet-tools',owner)});
        instances.set(owner,{runtime,tools:createRuntimeTools(runtime,owner,new SnapshotStore(path.join(process.env.DSH_HOME,'sweet-tools',owner,'snapshots')))});
      }
      return instances.get(owner).tools;
    };
    const specs=createRuntimeTools({},'schema-only');
    for(const spec of specs)ctx.tools.register(defineTool({
      name:spec.name,description:spec.description,parameters:spec.parameters,
      output:{schema:{type:'json'},render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}]},
      async execute(args,exec){
        const owner=String(exec.agent?.id??'');
        if(!/^[-a-zA-Z0-9_]+$/.test(owner))throw Error('Missing or invalid session owner');
        const result=await toolsFor(owner).find(tool=>tool.name===spec.name).execute(args,exec);
        // Upstream requires JSON output; omit optional undefined metadata explicitly.
        return JSON.parse(JSON.stringify(result??null));
      },
    }));
    ctx.on('dispose',()=>{for(const instance of instances.values())instance.runtime.close();});
  }
}
