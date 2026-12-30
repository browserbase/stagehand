export const candidatePage = `<!doctype html><title>Candidate scopes</title>
  <section id="a"><h2>Profile settings</h2><button id="first" onclick="document.body.dataset.clicked=this.id">Save</button>
    <div id="inner"><button id="second">Save</button></div></section>
  <section id="b"><h2>Billing settings</h2><button id="third">Save</button></section>
  <button id="outside">Outside</button>`;

export const controlsPage = `<!doctype html><title>Candidate controls</title>
  <form id="controls">
    <label>Email<input id="email" name="email" type="email"></label>
    <label>Readonly<input id="readonly" name="readonly" readonly value="Fixed"></label>
    <label>Disabled<input id="disabled" name="disabled" disabled></label>
    <label>Unavailable<input id="aria-disabled" name="aria-disabled" aria-disabled="true"></label>
    <label>Password<input id="password" name="password" type="password" value="secret-password-7391"></label>
    <label>Revealed<input id="revealed" name="revealed" type="password" value="secret-revealed-8264"></label>
    <label>Plan<select id="single" name="single"><option value="basic" selected>Basic</option>
      <option value="pro">Pro</option><option value="closed" disabled>Closed</option></select></label>
    <label>Colors<select id="multiple" name="multiple" multiple><option value="red">Red</option>
      <option value="blue">Blue</option></select></label>
    <label>Attachment<input id="upload" name="upload" type="file" accept=".txt" multiple></label>
    <div id="hidden-uploads"><input id="hidden-upload" name="hidden-upload" type="file" hidden>
      <input id="display-none-upload" name="display-none-upload" type="file" style="display:none"></div>
  </form>
  <div id="scroll-scope"><div id="scroller" style="height:80px;width:200px;overflow:auto">
    <div style="height:500px">Scrollable content</div></div></div>
  <script>document.getElementById('revealed').type='text';</script>`;

export const fieldsetPage = `<!doctype html><title>Fieldset candidates</title>
  <form id="checkout"><fieldset id="shipping"><legend>Shipping</legend>
    <label>City<input id="city" name="city"></label>
    <label><input id="fast" type="radio" name="speed" value="fast">Fast</label>
    <label>Country<select id="country" name="country"><option value="us">US</option>
      <option value="ca">Canada</option></select></label>
    <button id="apply" type="button">Apply</button>
    <a id="help" href="/child">Help</a>
  </fieldset></form>`;

export const styledControlsPage = `<!doctype html><title>Styled controls</title>
  <form id="styled">
    <label id="newsletter">Newsletter<input id="off-check" type="checkbox" style="position:absolute;left:-9999px"></label>
    <label>Resume<input id="off-file" type="file" style="position:absolute;left:-9999px"></label>
    <label>Size<select id="off-select" style="position:absolute;left:-9999px">
      <option value="s">Small</option><option value="l">Large</option></select></label>
    <label>Nickname<input id="off-text" style="position:absolute;left:-9999px"></label>
    <label>Locked<input id="no-pointer" style="pointer-events:none"></label>
    <button id="no-pointer-button" type="button" style="pointer-events:none">Unreachable</button>
    <label>Date<input id="readonly-picker" type="date" readonly value="2026-01-01"></label>
    <label>Off<input id="disabled" disabled></label>
  </form>`;

export const dropdownsPage = `<!doctype html><title>Dropdowns</title>
  <label>Board<select id="board"><option value="a">Accountancy</option>
    <option value="b">Acupuncture</option><option value="c">Architects</option></select></label>
  <label>License type<select id="license">${Array.from(
    { length: 300 },
    (_, index) =>
      `<option value="${index + 1}"${index === 199 ? " selected" : ""}>License ${index + 1}</option>`,
  ).join("")}</select></label>`;

export const tallPage = `<!doctype html><html id="doc"><title>Tall</title>
  <div id="wrap"><div id="panel" style="height:80px;width:200px;overflow:auto">
    <div style="height:800px">Log lines</div></div></div>
  <div style="height:4000px">Long content</div></html>`;

export const editablePage = `<!doctype html><title>Editable content</title>
  <h2>Compose</h2>
  <div id="draft" contenteditable="true">DRAFT-SECRET email <b>bold</b> body</div>
  <div id="locked" contenteditable="true" aria-disabled="true">LOCKED-SECRET draft</div>
  <span aria-hidden="true">ARIA-HIDDEN-NOTE</span><span>VISIBLE-NOTE</span>
  <label>Folder<select id="folder"><option value="in">Inbox</option>
    <option value="sent">Sent</option></select></label>`;

export const modalPage = `<!doctype html><title>Modal</title>
  <label>Background<input id="background" name="background"></label>
  <label>Background plan<select id="background-plan"><option>Free</option></select></label>
  <label id="background-terms">Background terms<input id="background-check" type="checkbox" style="position:absolute;left:-9999px"></label>
  <dialog id="dialog"><label>Code<input id="in-dialog" name="code"></label></dialog>
  <script>document.getElementById('dialog').showModal();</script>`;

export const togglesPage = `<!doctype html><title>Toggles</title>
  <style>.off { position: absolute; left: -9999px; } label { display: block; padding: 4px; }</style>
  <label id="terms"><input id="terms-input" type="checkbox" class="off"><span>&#9634;</span> Accept the terms</label>
  <input id="news-input" type="checkbox" class="off" checked><label id="news" for="news-input">Send me news</label>
  <label id="basic"><input id="basic-input" type="radio" name="plan" class="off" checked> Basic plan</label>
  <label id="pro"><input id="pro-input" type="radio" name="plan" class="off"> Pro plan</label>
  <label id="clipped">Remember me<input id="clipped-input" type="checkbox"
    style="position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip:rect(0,0,0,0)"></label>
  <label id="dark"><input id="dark-input" type="checkbox" style="display:none"> Dark mode</label>
  <input id="large-input" type="radio" name="size" style="display:none"><label id="large" for="large-input">Large size</label>
  <label id="beta"><input id="beta-input" type="checkbox" style="visibility:hidden;position:absolute"> Beta features</label>
  <label id="nickname">Nickname<input id="nickname-input" style="display:none"></label>
  <label id="signed-in" onclick="void 0"><input id="signed-in-input" type="checkbox" class="off"> Keep me signed in</label>
  <div id="card" onclick="void 0" style="cursor:pointer"><label id="xl"><input id="xl-input" type="radio" name="size" style="display:none"> Extra large size</label></div>
  <fieldset disabled><label id="locked"><input id="locked-input" type="checkbox" style="display:none"> Locked option</label></fieldset>`;

const longLabel = (subject: string) =>
  `${subject}, including dimensions, weight, warranty ${"& more ".repeat(40)}`.trim();

export const iconsPage = `<!doctype html><title>Icons</title>
  <style>.icon::before { content: "i"; }</style>
  <button id="info" type="button" class="icon" aria-label="${longLabel("Show product details for the wireless keyboard")}"></button>
  <a id="named" href="/keyboard" title="${longLabel("A wireless keyboard")}">Wireless keyboard</a>`;

export const childPage = `<!doctype html><title>Child candidate</title>
  <button id="child-button" onclick="document.body.dataset.clicked='yes'">Child action</button>`;

export const shadowPage = `<!doctype html><title>Shadow candidates</title>
  <div id="open"><button id="open-slotted">Slotted action</button></div>
  <div id="closed"><button id="closed-slotted">Slotted action</button></div>
  <button id="outside">Outside</button>
  <script>
    for (const mode of ['open', 'closed']) {
      const root = document.getElementById(mode).attachShadow({ mode });
      root.innerHTML = '<slot></slot><button id="' + mode + '-button">Shadow action</button><div id="nested"></div>';
      root.getElementById('nested').attachShadow({ mode: mode === 'open' ? 'closed' : 'open' }).innerHTML =
        '<button id="' + mode + '-nested">Nested action</button>';
    }
  </script>`;
