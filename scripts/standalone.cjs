// Package the review prototype for offline use without a web server.
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
const source = name => readFileSync(join(root, "prototype", name), "utf8");
const font = readFileSync(join(root, "prototype/assets/jetbrains-mono.woff2"), "base64");
const licenses = ["JetBrains-Mono", "Lucide", "Insight"].map(name => source("assets/" + name + "-LICENSE.txt"));
const scripts = [];
const html = source("index.html")
  .replace(/<link rel="stylesheet" href="([\w.-]+)">/g,
    (_, file) => "<style>" + source(file).replace("assets/jetbrains-mono.woff2", "data:font/woff2;base64," + font) + "</style>")
  .replace(/<script defer src="([\w.-]+)"><\/script>/g, (_, file) => {
    scripts.push("<script>\n" + source(file).replaceAll("</script", "<\\/script") + "\n</script>");
    return "";
  })
  .replace("</body>", () => scripts.join("\n") + "\n</body>")
  .replace("</head>", () => "<!--\n" + licenses.join("\n\n") + "\n-->\n</head>");

mkdirSync(join(root, "outputs"), { recursive: true });
const file = join(root, "outputs", "ProbeX-Debug.html");
writeFileSync(file, html);
console.log(file);
