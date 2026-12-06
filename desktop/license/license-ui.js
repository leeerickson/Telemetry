// Registration window behaviour. Talks to the main process only through window.silm (preload.js).
(async () => {
  const $ = (id) => document.getElementById(id);
  const mode = new URLSearchParams(location.search).get('mode') || 'menu';   // startup | required | menu

  function say(el, text, ok) {
    el.textContent = text;
    el.classList.toggle('ok', !!ok);
    el.hidden = !text;
  }

  async function busy(btn, fn) {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Please wait…';
    try { return await fn(); } finally { btn.disabled = false; btn.textContent = label; }
  }

  async function render() {
    const st = await window.silm.status();
    say($('state'), st.message);
    $('state').classList.toggle('ok', st.state === 'licensed');
    if (st.email && !$('email').value) $('email').value = st.email;
    $('remove').hidden = st.state !== 'licensed';
    if (st.state === 'licensed') $('close').textContent = 'Close';
    else if (mode === 'required' || !st.allowed) $('close').textContent = 'Quit';
    else if (st.state === 'trial') $('close').textContent = 'Continue trial (' + st.daysLeft + ' day' + (st.daysLeft === 1 ? '' : 's') + ' left)';
    else $('close').textContent = 'Close';
    return st;
  }

  $('close').addEventListener('click', async () => {
    const st = await window.silm.status();
    window.silm.close(st.allowed && mode !== 'required' ? 'continue' : (st.state === 'licensed' ? 'registered' : 'quit'));
  });

  $('go').addEventListener('click', () => busy($('go'), async () => {
    const email = $('email').value.trim(), code = $('code').value.trim();
    if (!email || !code) { say($('msg'), 'Enter your email address and registration code.'); return; }
    const r = await window.silm.activate(email, code);
    if (!r.ok) { say($('msg'), r.message); return; }
    say($('msg'), r.message, true);
    await render();
    setTimeout(() => window.silm.close('registered'), 900);
  }));

  $('paste').addEventListener('click', async () => { $('code').value = (await window.silm.paste()).trim(); $('code').focus(); });
  $('page').addEventListener('click', () => window.silm.openPage());

  $('lost').addEventListener('click', () => busy($('lost'), async () => {
    const email = $('email').value.trim();
    if (!email.includes('@')) { say($('msg'), 'Type your email address in the Email box first.'); return; }
    const r = await window.silm.resend(email);
    say($('msg'), r.message, r.ok);
  }));

  $('remove').addEventListener('click', async () => {
    if (!confirm('Remove the registration from this computer?')) return;
    await window.silm.deactivate();
    $('code').value = '';
    say($('msg'), '');
    await render();
  });

  // request form
  $('request').addEventListener('click', () => {
    $('register').hidden = true;
    $('requestForm').hidden = false;
    if (!$('remail').value) $('remail').value = $('email').value.trim();
    $('rname').focus();
  });
  $('rback').addEventListener('click', () => { $('requestForm').hidden = true; $('register').hidden = false; });
  $('rsend').addEventListener('click', () => busy($('rsend'), async () => {
    const name = $('rname').value.trim(), email = $('remail').value.trim();
    if (!name || !email.includes('@')) { say($('rmsgOut'), 'Please enter your name and a valid email address.'); return; }
    const r = await window.silm.request(name, email, $('rmsg').value);
    say($('rmsgOut'), r.message, r.ok);
    if (r.ok) $('email').value = email;
  }));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !$('register').hidden && document.activeElement !== $('code')) $('go').click();
  });

  await render();
  ($('email').value ? $('code') : $('email')).focus();
})();
