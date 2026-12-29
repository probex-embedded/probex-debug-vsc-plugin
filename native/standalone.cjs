const {text:pxText}=require("../prototype/i18n.js");
const vscode = require("vscode");
const language=require("./language.cjs");
const { readFileSync } = require("node:fs");
const { randomBytes } = require("node:crypto");

function previewHtml(root, webview) {
  const nonce = randomBytes(16).toString("base64");
  const resource = (name) => webview.asWebviewUri(vscode.Uri.joinPath(root, name));
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `img-src ${webview.cspSource} data:`,
  ].join("; ");

  return readFileSync(vscode.Uri.joinPath(root, "index.html").fsPath, "utf8")
    .replace('<html lang="zh-CN">', `<html ${language.attributes()} class="webview">`)
    .replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace(/(href|src)="(?:\.\/)?([\w.-]+\.(?:css|js))"/g,
      (_, attr, name) => `${attr}="${resource(name)}"`)
    .replace(/<script /g, `<script nonce="${nonce}" `);
}

exports.registerStandalone = (context) => {
  const root = vscode.Uri.joinPath(context.extensionUri, "prototype");
  let panel;
  const openPreview = vscode.commands.registerCommand("probex.standalone", () => {
    if (panel) {
      panel.reveal();
      return;
    }
    panel = vscode.window.createWebviewPanel(
      "probex.standalone",
      pxText("ProbeX · 独立工作台"),
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [root], retainContextWhenHidden: true },
    );
    panel.onDidDispose(() => { panel = undefined; });
    language.bind(panel,()=>pxText("ProbeX · 独立工作台"));
    panel.webview.html = previewHtml(root, panel.webview);
  });
  context.subscriptions.push(openPreview, new vscode.Disposable(() => panel?.dispose()));
};
