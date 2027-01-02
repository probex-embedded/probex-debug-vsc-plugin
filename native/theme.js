// SPDX-License-Identifier: BSD-3-Clause
// The editor owns the body class and injects its color tokens on theme changes.
window.addEventListener("message",event=>{
  if(event.data?.type!=="probex.theme")return;
  event.stopImmediatePropagation();
  document.body.dataset.probexTheme=event.data.theme;
});
