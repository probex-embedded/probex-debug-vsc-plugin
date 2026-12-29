// SPDX-License-Identifier: BSD-3-Clause
"use strict";
const {memberPath}=require("./insight-live.cjs");

// Use Insight's member-path rules with the character positions VS Code needs.
// Allow pure index arithmetic. A call, cast or mutating subscript
// cannot become a lookup of the unqualified member that follows it.
function expressionAt(line,column){
  if(column<0 || column>=line.length)return;
  let previous,from=0,start=0;
  const tokenPattern=/\/\/.*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\b[A-Za-z_]\w*\b|\[\s*(?:[A-Za-z_]\w*|\d+)(?:\s*[+*/%\-]\s*(?:[A-Za-z_]\w*|\d+))*\s*\]/g;
  for(const {0:token,index} of line.matchAll(tokenPattern)){
    const gap=line.slice(from,index);
    const end=index+token.length;
    if(column<index)return;
    from=end;
    if(token.startsWith("[")){
      previous=previous && !gap.trim()?previous+token.replace(/\s/g,""):undefined;
    }else if(/^[A-Za-z_]/.test(token)){
      previous=gap.trimEnd().endsWith("::")?undefined:memberPath(previous,gap,token);
      if(previous===token)start=index;
    }else previous=undefined;
    if(column>=end)continue;
    if(!previous || /^\s*(?:\(|::)/.test(line.slice(end)))return;
    return {start,end,expression:previous};
  }
}

// Register for the lifetime of the active ProbeX session. A permanent
// language provider would suppress VS Code's fallback for other debuggers.
function sourceHovers(vscode,getActive,linked){
  let registration;
  const {languages,debug,Range,EvaluatableExpression}=vscode;
  const provider={
    provideEvaluatableExpression(document,position){
      const adapter=getActive();
      if(adapter?.session.phase!=="paused" || !linked(document))return;
      const line=position.line;
      const editor=vscode.window?.activeTextEditor,selection=editor?.selection;
      if(editor?.document===document && selection && !selection.isEmpty && selection.isSingleLine && selection.contains(position)){
        const text=document.getText(selection).trim();
        if(text && !/\+\+|--|;|(?<![=!<>])=(?!=)|\w\s*\(/.test(text))return new EvaluatableExpression(selection,text);
      }
      const candidate=expressionAt(document.lineAt(line).text,position.character);
      if(!candidate)return;
      const {start,end,expression}=candidate;
      const root=expression.match(/^\w+/)[0];
      const {scene}=adapter.session;
      const frame=scene.selectedFrameId!=null?adapter.debugInfo?.frameById?.get(scene.selectedFrameId):adapter.debugInfo?.frames[scene.selectedFrame??0];
      if(!frame)return;
      if(!frame.items.some(v=>v.name===root) && !Object.hasOwn(scene.variables,root) &&
        adapter.target.image.addressSymbols.get(root)==null && !adapter.globalSymbol(root))return;
      return new EvaluatableExpression(new Range(line,start,line,end),expression);
    }
  };
  function sync(){
    if(!getActive()){
      registration?.dispose();
      registration=undefined;
    }else if(!registration){
      registration=languages.registerEvaluatableExpressionProvider(["c","cpp"],provider);
    }
  }
  const listener=debug.onDidChangeActiveDebugSession(sync);
  return {sync,dispose(){registration?.dispose();listener.dispose()}};
}
module.exports={expressionAt,sourceHovers};

