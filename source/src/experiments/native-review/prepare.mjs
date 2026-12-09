import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(here, '../../..');
const renderer = 'index-qpuCYRhC.js';
const stylesheet = 'win-CFJDRlQX.css';
const rendererHash = '146ef532a2405ceb99a90a4f616cfb74de84949b6787b9758389de5267d48e7d';
const cssHash = 'fbe51b64c3f99eb036c1a093e992cc49731169bf15f6ad45a6357a078c5c9e4a';
const exeHash = '7f463a8c4f762b61c276cda71f3fb87c4871d1753b417a83744d98de5f8e7672';
const digest = data => createHash('sha256').update(data).digest('hex');

export async function bridgeSource() {
  const views = join(root, 'src/extension/views');
  const files = ['markdown.js', 'thread.js', 'review-index.js', 'panel-thread.js', 'panel-query.js', 'comment-time.js', 'snapshot.js', 'edit.js', 'source-lines.js', 'tokens.js'];
  const [nativeReview, resolution, ...modules] = await Promise.all([
    join(here, 'native-review.mjs'), join(views, 'resolution.js'), ...files.map(name => join(views, name)),
  ].map(async file => (await readFile(file, 'utf8')).replace(/^import [^\r\n]+\r?\n/gm, '')
    .replace(/^export \{[^\r\n]+\};\r?\n/gm, '')
    .replace(/^export (?=function\b|const\b|class\b)/gm, '')));
  const code = `(() => {\n${modules.join('\n')}
const { isRevisionKind, resolveTokenEdit, validateEdits } = (() => {
${resolution}
return { isRevisionKind, resolveTokenEdit, validateEdits };
})();
${nativeReview}\nreturn { commentViews, reviewProjection, renderComment, renderCommentGroup, locateNativeComment, renderKind, reviewLines, reviewSourceRange, createReviewToolbar, createReviewComment, renderReplyTrigger, renderNativeReviewSearch, selectNativeReviewRows, commentTimeFormats, planNativeReviewResolution, editMessages };\n})()`;
  // Check the exact pasted bridge, including names and module linking.
  const exported = runInNewContext(code);
  assert.equal(typeof exported.commentViews, 'function');
  assert.equal(typeof exported.renderComment, 'function');
  return code;
}

function replaceOnce(value, before, after) {
  const at = value.indexOf(before);
  assert(at >= 0 && value.indexOf(before, at + before.length) < 0, `Expected exactly one ${before}`);
  return value.slice(0, at) + after + value.slice(at + before.length);
}

export function patchRenderer(source, bridge, { legacy = false } = {}) {
  assert.equal(digest(source), rendererHash, 'Unsupported Typora renderer. Expected the pinned Windows beta4 build.');
  const start = source.indexOf('function DY(){');
  const end = source.indexOf('function OY(', start);
  assert(start >= 0 && end > start);
  let component = source.slice(start, end);
  component = replaceOnce(component, 'c=!e.options.readOnly;if(!i)', `
    cmWatchEditability=f.useCallback(notify=>{
      const stopReadOnly=e.onReadOnlyChanged?.(notify),stopSourceMode=t?.sourceMode?.subscribe(notify);
      return ()=>{stopReadOnly?.();stopSourceMode?.()};
    },[e,t]),
    c=f.useSyncExternalStore(cmWatchEditability,()=>!e.options.readOnly&&!e.locked&&!e.sourceMode);
    const [cmExtensionSettings]=Rt("extensions.settings");
    const cmNativeSettings=()=>({...$i.settings("bug320.criticmarkup"),...cmExtensionSettings?.["bug320.criticmarkup"]});
    const cmSettings=cmNativeSettings();
    const cmMarkMode=cmSettings.resolutionMode==="mark";
    const cmFootnotes=cmSettings.footnoteCommentsEnabled!==false;
    const cmProjection=f.useMemo(()=>cmNativePrototype.reviewProjection(n,o,cmFootnotes,i),[n,o,n.version,i,cmFootnotes]);
    const cmNativeLines=f.useMemo(()=>cmNativePrototype.reviewLines(n,[...cmProjection.rows,...cmProjection.handledRows],d=>new la().serializeExact(d)),[n,cmProjection,n.version]);if(!i)`);
  component = replaceOnce(component, ';if(!i)return', `;
    const [cmNativeDraft,cmNativeSetDraft]=f.useState(null);
    const [cmNativeSearch,cmNativeSetSearch]=f.useState(null);
    const [cmResolutionFeedback,cmSetResolutionFeedback]=f.useState(null);
    const cmCurrentSearch=i&&cmNativeSearch?.document===n?cmNativeSearch:null;
    if(cmNativeSearch&&!cmCurrentSearch)cmNativeSetSearch(null);
    const cmQuery=cmCurrentSearch?.query??"";
    const cmFilter=cmCurrentSearch?.filter??"all";
    const cmList=f.useMemo(()=>cmNativePrototype.selectNativeReviewRows(cmProjection,cmQuery,cmFilter,cmNativeDraft),[cmProjection,cmQuery,cmFilter,cmNativeDraft]);
    if(!i)return`);
  component = replaceOnce(component, 'const u=o.filter', `const cmTimeFormats=cmNativePrototype.commentTimeFormats(cmNativeSettings());
    const cmNativeCommentAction=(view,message,editing)=>cmNativePrototype.renderReplyTrigger(s,L,e,view,message,cmNativeDraft,cmNativeSetDraft,editing);
    const cmLocateReply=row=>{
      const reveal=range=>void cmReviewReveal(e,t,{...range,to:range.from},range,()=>e.document===n);
      if(row[0].handled){
        const range=cmNativePrototype.reviewSourceRange(e.document,row);
        if(range)reveal(range);
      }else cmNativePrototype.locateNativeComment(e.document,row,reveal);
    };
    const cmNativeActions=(row,view,message)=>c?s.jsx("span",{className:"cm-native-reply-actions",
      children:s.jsx(PY,{change:!1,onResolve:w=>l([row[1]],w),reply:cmNativeCommentAction(view,message,false),edit:cmNativeCommentAction(view,message,true)})}):null;
    const cmNativeMessage=view=>s.jsx(cmNativeCommentComponent,{editor:e,translate:L,view,settings:cmNativeSettings,draft:cmNativeDraft,setDraft:cmNativeSetDraft,
      write:(text,range)=>bS(e,{text,cursor:null,stops:[]},{range}),
      locateReply:cmLocateReply,timeFormats:cmTimeFormats,renderReplyActions:(row,message)=>cmNativeActions(row,view,message)});
    const cmNativeComment=(view,handled)=>cmNativePrototype.renderCommentGroup(s,L,view,
      handled?entry=>cmNativePrototype.renderComment(s,L,entry,undefined,undefined,cmLocateReply,cmTimeFormats):cmNativeMessage,
      handled?()=>null:cmNativeActions,cmLocateReply);
    const cmResolve=(rows,accept)=>{
      if(!cmMarkMode){
        if(e.document!==n||e.options.readOnly||e.locked||e.sourceMode)return;
        cmSetResolutionFeedback(null);
        l(rows.map(([,range])=>range),accept);
        return;
      }
      let edits;
      try{
        edits=cmNativePrototype.planNativeReviewResolution(e,cmProjection,rows,accept?"accept":"reject");
      }catch(error){
        cmSetResolutionFeedback({document:n,code:error.message==="stale"?"stale":"syntax"});
        return;
      }
      if(edits.length){
        const deltas=edits.map(({blockId,from,to,text})=>wi({anchor:{blockId,offset:from},focus:{blockId,offset:to}},text,ti.Command));
        yt.shared.transition(e,()=>{Yt.shared.applyDelta(deltas,e)});
      }
      cmSetResolutionFeedback(null);
    };
    const u=o.filter`);
  component = replaceOnce(component, 'const u=o.filter(([g])=>zk(g)).map(([,g])=>g)', 'const u=cmMarkMode?[...cmProjection.revisions.keys()]:cmProjection.revisionRows');
  component = replaceOnce(component, 'onClick:()=>l(u,!0)', 'onClick:()=>cmResolve(u,!0)');
  component = replaceOnce(component, 'onClick:()=>l(u,!1)', 'onClick:()=>cmResolve(u,!1)');
  component = replaceOnce(component, 'a=f.useCallback(g=>void il(e,g[1]),[e])',
    'a=f.useCallback(g=>{const range=cmNativePrototype.reviewSourceRange(e.document,g);if(range)void cmReviewReveal(e,t,{...range,to:range.from},range,()=>e.document===n)},[e,t,n])');
  const empty = 's.jsx("div",{className:"wb-detail-empty","data-detail-selection-region":!0,children:s.jsx("p",{children:L("No review marks in this document.")})})';
  component = replaceOnce(component, `if(o.length===0)return ${empty};`, '');
  component = replaceOnce(component, 'children:[s.jsxs("div",{className:"wb-spelling-header"',
    'children:[s.jsxs("div",{className:"cm-native-review-dock",children:[s.jsxs("div",{className:"wb-spelling-header"');
  component = replaceOnce(component, 'children:LY(o)', 'children:LY(cmProjection.rows)||(L("Review")==="审阅"?"0 处修改 · 0 条批注":"0 changes · 0 comments")');
  component = replaceOnce(component, '})]}),s.jsx("ul",{className:"wb-spelling-list"',
    `})]}),s.jsx(cmNativeToolbar,{editor:e,translate:L,settings:cmNativeSettings,write:(text,range)=>{const ok=bS(e,{text,cursor:null,stops:[]},{range});if(ok)tn.from(e)?.focusSelection();return ok}}),
    cmNativePrototype.renderNativeReviewSearch(s,L,cmQuery,cmFilter,
      query=>cmNativeSetSearch({document:n,query,filter:cmFilter}),filter=>cmNativeSetSearch({document:n,query:cmQuery,filter}))]}),
    cmResolutionFeedback?.document===n?s.jsx("div",{className:"cm-native-review-feedback",role:"status",
      children:L("Review")==="审阅"?cmNativePrototype.editMessages[cmResolutionFeedback.code]:
        cmResolutionFeedback.code==="stale"?"The review item has changed or cannot be edited.":"The revision could not be applied because its markup conflicts."}):null,
    cmList.some(entry=>entry.visible)?null:cmProjection.search.size===0&&cmFilter==="all"&&!cmQuery.trim()?${empty}:
      s.jsx("div",{className:"wb-detail-empty",role:"status",children:s.jsx("p",{children:L("Review")==="审阅"?"没有匹配的审阅项。":"No matching review items."})}),
    s.jsx("ul",{className:"wb-spelling-list"`);
  component = replaceOnce(component, 'children:o.map(g=>{const[b,y]=g;return s.jsxs("li",{',
    'children:cmList.map(({row:g,change:b,visible})=>{const y=g[1],cmNativeView=cmProjection.views.get(g),cmCommentHighlight=b.kind==="highlight"&&typeof b.comment==="string",cmDisplayKind=cmCommentHighlight?"comment":b.kind;return s.jsxs("li",{hidden:!visible,');
  component = replaceOnce(component, '"data-kind":b.kind', '"data-kind":cmDisplayKind,"data-highlight-comment":cmCommentHighlight?"":undefined');
  component = replaceOnce(component, 's.jsx("span",{className:"wb-review-kind",children:L(NY[b.kind])})',
    'cmNativePrototype.renderKind(s,L,cmDisplayKind,cmCommentHighlight?(L("Review")==="审阅"?"评论":"Comment"):L(NY[b.kind]),cmNativeLines.get(y),cmProjection.numbers.get(g))');
  component = replaceOnce(component, 's.jsx("span",{className:"wb-review-text",children:b.kind===',
    's.jsx(b.kind==="comment"&&cmNativeView?"div":"span",{className:"wb-review-text",children:b.kind===');
  component = replaceOnce(component, 'b.kind==="comment"?b.text:s.jsx(OY',
    'b.kind==="comment"?(cmNativeView?cmNativeComment(cmNativeView,b.handled):b.text):s.jsx(OY');
  component = replaceOnce(component, 's.jsx("span",{className:"wb-review-comment",children:b.comment})',
    's.jsxs(cmNativeView||b.footnote||cmProjection.attachedNumbers.has(g)?"div":"span",{className:"wb-review-comment",children:[cmProjection.attachedNumbers.has(g)?s.jsx("span",{className:"cm-native-review-number",children:"#"+cmProjection.attachedNumbers.get(g)}):null,cmNativeView?cmNativeComment(cmNativeView,b.handled):b.comment]})');
  component = replaceOnce(component, 'c&&s.jsx(PY,{change:zk(b),onResolve:w=>l([y],w)})',
    'b.footnote||b.handled||cmMarkMode&&zk(b)&&!cmProjection.revisions.has(g)?s.jsx("span",{className:"wb-review-actions cm-native-review-readonly",children:b.handled?(L("Review")==="审阅"?"已处理":"Handled"):(L("Review")==="审阅"?"只读":"Read only")}):c&&s.jsx(PY,{change:zk(b),onResolve:w=>zk(b)?cmResolve([g],w):l([y],w),mark:cmMarkMode&&zk(b),reply:cmNativeCommentAction(cmNativeView,cmNativeView?.message,false),edit:cmNativeCommentAction(cmNativeView,cmNativeView?.message,true)})');
  component = replaceOnce(component, '`${y.blockId}:${y.from}`', '`${y.blockId}:${y.from}${b.handled?":handled":""}`');
  component = replaceOnce(component, 'function PY({change:t,onResolve:e})', 'function PY({change:t,onResolve:e,reply:r,edit:a,mark:m})');
  component = replaceOnce(component, 'const n=(i,r,o)=>s.jsx("button",{type:"button",className:"wb-attachments-row-action","aria-label":L(i),"data-tooltip":L(i),',
    `const n=(i,r,o)=>{
      const label=m?(L("Review")==="审阅"?(r?"接受（标记模式）":"拒绝（标记模式）"):(r?"Accept (mark mode)":"Reject (mark mode)")):L(i);
      return s.jsx("button",{type:"button",className:"wb-attachments-row-action","data-resolution-mode":t?(m?"mark":"modify"):undefined,"aria-label":label,"data-tooltip":label,`);
  component = replaceOnce(component, 'e(r)},children:o});return s.jsx("span"', 'e(r)},children:o})};return s.jsx("span"');
  component = replaceOnce(component, 'return s.jsx("span",{className:"wb-review-actions",children:t?',
    'return s.jsxs("span",{className:"wb-review-actions",children:[a,r,t?');
  component = replaceOnce(component, 'n("Resolve",!0,s.jsx(bi,{size:12,"aria-hidden":"true"}))})}',
    'n("Resolve",!0,s.jsx(bi,{size:12,"aria-hidden":"true"}))]})}');
  const shared = `const cmNativePrototype=${bridge};\nconst cmNativeToolbar=cmNativePrototype.createReviewToolbar(s,f);\nconst cmNativeCommentComponent=cmNativePrototype.createReviewComment(s,f);\n` + `
const cmReviewRequests=new WeakMap();
async function cmReviewReveal(editor,session,caret,range,current){
  const document=editor.document, request={}, block=document.getBlock(caret.blockId);
  if(!current()||!block)return false;
  const source=block.text;
  cmReviewRequests.set(editor,request);
  if(editor.options.readOnly&&!editor.locked&&typeof session?.activateSharedView==="function"){
    try{await session.activateSharedView()}catch{}
  }
  if(!current()||editor.document!==document||cmReviewRequests.get(editor)!==request||document.getBlock(caret.blockId)?.text!==source)return false;
  const located=Zd(editor,caret,"auto");
  if(located!==false)void il(editor,range);
  return located;
}
`;
  if (legacy) return `${source.slice(0, start)}${shared}${component}${source.slice(end)}`;
  const enhanced = replaceOnce(replaceOnce(component, 'function DY(){', 'function cmNativeEnhancedReview(){'),
    'function PY(', 'function cmNativeReviewActions(').replaceAll('s.jsx(PY,', 's.jsx(cmNativeReviewActions,');
  const native = replaceOnce(source.slice(start, end), 'function DY(){', 'function cmNativeOriginalReview(){');
  // Keep the original component intact, including its action handlers and hooks.
  const switcher = `function DY(){
    const [settings]=Rt("extensions.settings");
    const registry=f.useSyncExternalStore($i.subscribe,()=>$i.snapshot());
    const id="bug320.criticmarkup";
    const active=registry.extensions.find(extension=>extension.id===id)?.status==="active";
    const configured=settings?.[id]?.nativeReviewEnhancementEnabled;
    return s.jsx(active&&(typeof configured==="boolean"?configured:$i.settings(id).nativeReviewEnhancementEnabled===true)
      ?cmNativeEnhancedReview:cmNativeOriginalReview,{});
  }`;
  const patched = `${source.slice(0, start)}${shared}${switcher}${native}${enhanced}${source.slice(end)}`;
  return replaceOnce(patched,
    'reveal:B=>{if(!k)throw new Error("No document permission.");Zd(a.current.editorState,{blockId:B.blockId,from:B.from??-1,to:B.to??-1})}',
    `reveal:async B=>{
      if(!k)throw new Error("No document permission.");
      const {editorState:F,session:V}=a.current;
      if(B.prepareWrite===true&&S==="bug320.criticmarkup"){
        if(y.permissions.document!=="write"||F.locked||!F.document.getBlock(B.blockId))return false;
        const document=F.document;
        if(F.options.readOnly)await V.activateSharedView();
        if(a.current.session!==V||a.current.editorState!==F||F.document!==document||F.locked||F.options.readOnly)return false;
      }
      const caret={blockId:B.blockId,from:B.from??-1,to:B.to??-1};
      const start=B.reviewFrom??caret.from,end=B.reviewTo??caret.to;
      if(S==="bug320.criticmarkup"&&(B.reviewTo!==undefined||B.reviewFrom!==undefined)&&
         Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&start<end&&
         caret.from===caret.to&&(caret.to===start||caret.to===end)&&end<=F.document.getBlock(caret.blockId)?.text?.length){
        return cmReviewReveal(F,V,caret,{blockId:caret.blockId,from:start,to:end},()=>a.current.session===V&&a.current.editorState===F);
      }
      Zd(F,caret);
    }`);
}

export function nativeReviewStylesheet(original, panel, prototype, { legacy = false } = {}) {
  const styles = [panel, prototype].join('\n');
  return legacy ? `${original}\n${styles}` : `${original}\n@scope (:root:has(.cm-native-review-dock)) {\n${styles}\n}\n`;
}

const xml = path => path.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function prepare(install) {
  const base = await realpath(install);
  const assets = join(base, 'Renderer', 'assets');
  const [exe, source, css, bridge, extraCss, cardCss] = await Promise.all([
    readFile(join(base, 'Typora.exe')), readFile(join(assets, renderer), 'utf8'), readFile(join(assets, stylesheet), 'utf8'),
    bridgeSource(), readFile(join(here, 'prototype.css'), 'utf8'), readFile(join(root, 'src/theme/criticmarkup-native-panel.css'), 'utf8'),
  ]);
  assert.equal(digest(exe), exeHash, 'Unsupported Typora.exe.');
  assert.equal(digest(css), cssHash, 'Unsupported Typora stylesheet.');
  // The isolated Windows Sandbox preview has no installed extension.
  const patched = patchRenderer(source, bridge, { legacy: true });
  const output = await realpath(join(root, 'dist-host'));
  const run = await mkdtemp(join(output, 'native-review-beta4-'));
  const input = join(run, 'input');
  const results = join(run, 'results');
  const app = join(input, 'Typora');
  await mkdir(app, { recursive: true });
  await mkdir(results);
  for (const entry of ['Typora.exe', 'Renderer', 'Resources', 'Microsoft.Web.WebView2.Core.dll', 'WebView2Loader.dll']) {
    await cp(join(base, entry), join(app, entry), { recursive: true, errorOnExist: true, force: false });
  }
  await writeFile(join(app, 'Renderer', 'assets', renderer), patched, 'utf8');
  await writeFile(join(app, 'Renderer', 'assets', stylesheet), `${css}\n${cardCss}\n${extraCss}`, 'utf8');
  await copyFile(join(here, 'review-fixture.md'), join(input, 'review-fixture.md'));
  for (const script of ['Start-Guest.ps1', 'Check-Guest.ps1']) {
    await writeFile(join(input, script), '\uFEFF' + await readFile(join(here, script), 'utf8'), 'utf8');
  }
  const launch = Buffer.from(`$file = Join-Path $env:TEMP 'CriticMarkup-Start-Guest.ps1'\n[IO.File]::WriteAllText($file, [IO.File]::ReadAllText('C:\\PrototypeInput\\Start-Guest.ps1'), [Text.UTF8Encoding]::new($true))\n& $file`, 'utf16le').toString('base64');
  await writeFile(join(run, 'Launch.wsb'), `<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>${xml(input)}</HostFolder><SandboxFolder>C:\\PrototypeInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>${xml(results)}</HostFolder><SandboxFolder>C:\\PrototypeResults</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -EncodedCommand ${launch}</Command></LogonCommand>
</Configuration>`, 'utf8');
  console.log(run);
}

if (import.meta.main) {
  assert(process.argv.length === 3, 'Usage: node src/experiments/native-review/prepare.mjs <Typora beta4 installation>');
  await prepare(process.argv[2]);
}
