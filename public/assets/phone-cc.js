/**
 * Selector de código de país para números de WhatsApp.
 * Uso: <input type="tel" name="phone" data-cc="CO">  (data-cc = país por defecto; "auto" = el elegido en la landing)
 * El input original queda oculto con el número completo en dígitos (ej: 573001234567), listo para enviar.
 * Para cambiarlo por código: input._ccSet("584121234567") · input._ccCountry("VE")
 */
(function () {
  const COUNTRIES = [
    // len/start: cómo es un celular local (sin el 0 inicial) para validar y detectar el país
    { iso: "CO", name: "Colombia", code: "57", flag: "/assets/flags/co.svg", ex: "300 123 4567", len: 10, start: "3", hint: "10 dígitos y empiezan por 3" },
    { iso: "VE", name: "Venezuela", code: "58", flag: "/assets/flags/ve.svg", ex: "412 123 4567", len: 10, start: "4", hint: "10 dígitos y empiezan por 4 (ej: 412, 414, 424)" },
    { iso: "EC", name: "Ecuador", code: "593", flag: "/assets/flags/ec.svg", ex: "99 123 4567", len: 9, start: "9", hint: "9 dígitos y empiezan por 9" },
    { iso: "MX", name: "México", code: "52", flag: "/assets/flags/mx.svg", ex: "55 1234 5678", len: 10, start: "", hint: "10 dígitos" },
  ];
  const OTHER = { iso: "XX", name: "Otro país", code: "", flag: "", ex: "Número" };
  const byIso = (i) => COUNTRIES.find((c) => c.iso === String(i || "").toUpperCase());
  const digits = (s) => String(s || "").replace(/\D/g, "");

  const fits = (c, l) => c && c.len && l.length === c.len && (!c.start || l.startsWith(c.start));
  /** País probable de un número local (sin código): Ecuador 9 dígitos con 9, Venezuela 10 con 4, Colombia 10 con 3. */
  const guess = (l) => { l = l.replace(/^0+/, ""); return ["EC", "VE", "CO"].map(byIso).find((c) => fits(c, l)); };
  function parse(value, fallback) {
    let d = digits(value);
    if (!d) return { c: fallback, local: "" };
    // Números guardados con +57 por error: 57 + celular de Ecuador (9…) o de Venezuela (4…)
    if (d.startsWith("57") && !d.startsWith("573")) { const g = guess(d.slice(2)); if (g && g.iso !== "CO") return { c: g, local: d.slice(2).replace(/^0+/, "") }; }
    for (const c of [...COUNTRIES].sort((a, b) => b.code.length - a.code.length)) {
      if (d.startsWith(c.code) && d.length > c.code.length + 6) return { c, local: d.slice(c.code.length) };
    }
    if (d.length === 10 && d.startsWith("3")) return { c: byIso("CO"), local: d }; // celular colombiano sin código
    if (fallback && fallback !== OTHER) return { c: fallback, local: d.replace(/^0+/, "") };
    return { c: OTHER, local: d, raw: true };
  }

  const css = `.cc{display:flex;gap:6px;align-items:stretch;position:relative}.cc>input{flex:1;min-width:0}
  .cc-btn{display:flex;align-items:center;gap:6px;flex:none;border:1px solid var(--line,#dfe7e3);background:var(--card,#fff);color:inherit;border-radius:12px;padding:0 10px;cursor:pointer;font:inherit;font-weight:700;min-height:44px}
  .cc-btn img{width:24px;height:17px;border-radius:3px;object-fit:cover;box-shadow:0 0 0 1px rgba(0,0,0,.08)}.cc-btn .gl{font-size:1.1rem}
  .cc-btn .ar{opacity:.5;font-size:.7rem}.cc-code{width:64px!important;flex:none!important;text-align:center}
  .cc-wrap{display:block}.cc-hint{font-size:.78rem;margin-top:.3rem;color:var(--muted,#62736d);min-height:1em}.cc-hint.bad{color:#b45309;font-weight:600}
  .cc-menu{position:absolute;z-index:90;top:calc(100% + 6px);left:0;min-width:230px;background:var(--card,#fff);color:var(--ink,#0f1d18);border:1px solid var(--line,#dfe7e3);border-radius:14px;box-shadow:0 18px 40px -12px rgba(0,0,0,.35);padding:6px}
  .cc-menu button{display:flex;align-items:center;gap:10px;width:100%;border:0;background:transparent;color:inherit;padding:.6rem .7rem;border-radius:10px;cursor:pointer;font:inherit;text-align:left}
  .cc-menu button:hover,.cc-menu button.on{background:rgba(14,159,110,.1)}.cc-menu img{width:24px;height:17px;border-radius:3px;object-fit:cover}.cc-menu small{margin-left:auto;opacity:.6;font-weight:700}`;

  function enhance(input) {
    if (input._ccDone) return;
    input._ccDone = true;
    if (!document.getElementById("cc-css")) document.head.insertAdjacentHTML("beforeend", `<style id="cc-css">${css}</style>`);
    let pref = input.dataset.cc;
    if (pref === "auto") { try { pref = localStorage.getItem("bioCountry") || "CO"; } catch { pref = "CO"; } }
    let { c, local } = parse(input.value, byIso(pref) || byIso("CO"));
    const wrap = document.createElement("div");
    wrap.className = "cc";
    const btn = document.createElement("button");
    btn.type = "button"; btn.className = "cc-btn"; btn.setAttribute("aria-label", "Código de país");
    const code = document.createElement("input");
    code.className = "cc-code"; code.inputMode = "numeric"; code.placeholder = "+"; code.setAttribute("aria-label", "Código de país");
    const tel = document.createElement("input");
    tel.type = "tel"; tel.inputMode = "tel"; tel.autocomplete = "tel-national";
    for (const a of ["required", "maxlength", "class", "style"]) if (input.hasAttribute(a)) tel.setAttribute(a, input.getAttribute(a));
    tel.removeAttribute("maxlength");
    input.removeAttribute("required");
    const outer = document.createElement("div");
    outer.className = "cc-wrap";
    const hint = document.createElement("div");
    hint.className = "cc-hint";
    input.parentNode.insertBefore(outer, input);
    outer.append(wrap, hint);
    wrap.append(btn, code, tel);
    input.type = "hidden";
    wrap.appendChild(input);
    let manual = false; // si la persona eligió el país a mano, no lo cambiamos solos

    const sync = () => {
      const cc = c === OTHER ? digits(code.value) : c.code;
      let l = digits(tel.value);
      if (cc && l.startsWith(cc) && l.length > cc.length + 6) l = l.slice(cc.length); // pegaron el número con código
      if (c !== OTHER) l = l.replace(/^0+/, "");
      input.value = l ? cc + l : "";
      // Muestra a qué número se enviará y avisa si no tiene el formato del país
      if (!l) { hint.textContent = ""; hint.className = "cc-hint"; }
      else if (c !== OTHER && c.len && !fits(c, l)) { hint.textContent = `⚠ Revisa el número: los celulares de ${c.name} tienen ${c.hint}.`; hint.className = "cc-hint bad"; }
      else { hint.textContent = `✓ Se enviará a +${cc} ${l}`; hint.className = "cc-hint"; }
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    /** Si el número escrito es claramente de otro país (y no se eligió a mano), cambia la bandera sola. */
    const autodetect = () => {
      if (manual || c === OTHER) return;
      const l = digits(tel.value);
      if (fits(c, l.replace(/^0+/, ""))) return;
      const g = guess(l);
      if (g && g !== c) { c = g; paint(); btn.animate?.([{ transform: "scale(1.15)" }, { transform: "scale(1)" }], { duration: 350 }); }
    };
    const paint = () => {
      btn.innerHTML = c === OTHER ? `<span class="gl">🌎</span><span class="ar">▾</span>` : `<img src="${c.flag}" alt="${c.name}"><span>+${c.code}</span><span class="ar">▾</span>`;
      code.style.display = c === OTHER ? "" : "none";
      tel.placeholder = input.getAttribute("placeholder") && c.iso === "CO" ? input.getAttribute("placeholder") : c.ex;
    };
    const choose = (n) => { manual = true; c = n; paint(); sync(); try { if (n !== OTHER) localStorage.setItem("ccLast", n.iso); } catch {} (n === OTHER ? code : tel).focus(); };
    btn.onclick = (e) => {
      e.stopPropagation();
      const open = wrap.querySelector(".cc-menu");
      document.querySelectorAll(".cc-menu").forEach((m) => m.remove());
      if (open) return;
      const m = document.createElement("div");
      m.className = "cc-menu";
      m.innerHTML = [...COUNTRIES, OTHER].map((x, i) => `<button type="button" data-i="${i}" class="${x === c ? "on" : ""}">${x.flag ? `<img src="${x.flag}" alt="">` : "🌎"}<span>${x.name}</span><small>${x.code ? "+" + x.code : ""}</small></button>`).join("");
      m.onclick = (ev) => { const b = ev.target.closest("[data-i]"); if (!b) return; ev.stopPropagation(); m.remove(); choose([...COUNTRIES, OTHER][+b.dataset.i]); };
      wrap.appendChild(m);
    };
    tel.addEventListener("input", (e) => { e.stopPropagation(); autodetect(); sync(); });
    code.addEventListener("input", (e) => { e.stopPropagation(); sync(); });
    if (c === OTHER) { code.value = ""; }
    tel.value = local;
    paint();
    if (local) sync();
    input._ccSet = (v) => { const p = parse(v, c === OTHER ? byIso("CO") : c); c = p.c; tel.value = p.local; paint(); sync(); };
    input._ccCountry = (iso) => { const n = byIso(iso); if (n && !digits(tel.value)) { c = n; paint(); sync(); } };
    input._ccFocus = () => tel.focus();
  }

  document.addEventListener("click", () => document.querySelectorAll(".cc-menu").forEach((m) => m.remove()));
  const scan = (root) => (root.querySelectorAll ? root.querySelectorAll("input[data-cc]") : []).forEach(enhance);
  const start = () => {
    scan(document);
    new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n.nodeType === 1 && (n.matches?.("input[data-cc]") ? enhance(n) : scan(n))))).observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  window.ccEnhance = enhance;
})();
