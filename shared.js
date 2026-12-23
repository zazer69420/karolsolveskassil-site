// Visit counting for the private stats page. The home page and the PDF viewer both load this
// file, so they count the same way. If it can't load, or the browser blocks storage, the site
// still works and nothing is counted.
//
// - A visit starts when the site opens in a fresh tab, or when someone comes back to an open
//   tab after this browser hasn't checked in for 30 minutes. Refreshing keeps the same visit.
// - A tab checks in every 30 seconds while it's on screen. It stops after 30 minutes without
//   a touch, click, scroll or key press, so a tab left open doesn't keep adding minutes.
window.siteCounter = (() => {
  const eventsUrl = 'https://events.karolsolveskassil.ca/';
  const CHECK_IN_MS = 30 * 1000;
  const AWAY_MS = 30 * 60 * 1000;
  const optOutKey = 'siteEngagementOptOut'; // Cookie: this browser isn't counted.
  const browserKey = 'siteEngagementBrowserId'; // localStorage: this browser.
  const checkInKey = 'siteEngagementLastCheckIn'; // localStorage: "<time> <visit>" of its latest check-in.
  const visitKey = 'siteEngagementVisitId'; // sessionStorage: this tab's visit.
  const sourceKey = 'siteEngagementSource'; // sessionStorage: where that visit came from, until it's saved.
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Counting must never break the page: blocked storage or a missing browser feature is ignored.
  const quietly = action => (...values) => {
    try { return action(...values); } catch { return undefined; }
  };

  // ----- Address settings: ?engagement=off or on, ?from=name and ?v=visit -----
  const address = new URL(location.href);
  const setting = address.searchParams.get('engagement');
  const fromTag = (address.searchParams.get('from') || '').toLowerCase();
  const passedVisit = address.searchParams.get('v') || '';
  quietly(() => {
    const names = ['engagement', 'from', 'v'].filter(name => address.searchParams.has(name));
    if (!names.length) return;
    for (const name of names) address.searchParams.delete(name);
    history.replaceState(null, '', address.pathname + address.search + address.hash);
  })();

  // The opt-out is a cookie for the whole domain, so the main domain, www,
  // and the stats page all see the same setting.
  function setOptOutCookie(on) {
    const domain = /(^|\.)karolsolveskassil\.ca$/.test(location.hostname) ? '; domain=karolsolveskassil.ca' : '';
    document.cookie = `${optOutKey}=${on ? '1' : ''}; path=/${domain}; max-age=${on ? 34560000 : 0}; secure; samesite=lax`;
  }
  // Pages opened from a folder, search engines and browsers run by a script aren't visitors.
  const notAVisitor = location.protocol === 'file:' || navigator.webdriver ||
    /bot[/-]|crawler|spider|headless|lighthouse/i.test(navigator.userAgent);
  function trackingOff() {
    if (notAVisitor) return true;
    try { return document.cookie.split('; ').includes(`${optOutKey}=1`); }
    catch { return false; }
  }
  quietly(() => {
    // Move an older per-domain opt-out into the shared cookie once.
    if (localStorage.getItem(optOutKey) === '1') {
      setOptOutCookie(true);
      localStorage.removeItem(optOutKey);
    }
  })();
  quietly(() => {
    if (setting === 'off') setOptOutCookie(true);
    else if (setting === 'on') setOptOutCookie(false);
    else if (document.cookie.split('; ').includes(`${optOutKey}=1`)) setOptOutCookie(true); // Renew so it doesn't expire.
  })();

  // ----- Sending -----
  // Sent as plain text, which the events Worker reads the same way as JSON. Marking it as JSON
  // would make the browser ask permission first, doubling the number of requests. With
  // keepalive, a message still arrives if the tab is closed straight after.
  const post = (path, body) => fetch(eventsUrl + path, { method: 'POST', body: JSON.stringify(body), keepalive: true });
  const send = quietly((path, body) => {
    // Chrome sometimes loads a page before anyone opens it. Its messages wait until someone does.
    if (document.prerendering) document.addEventListener('prerenderingchange', () => send(path, body), { once: true });
    else if (!trackingOff()) post(path, body).catch(() => {});
  });

  // ----- This tab's visit -----
  const navigation = quietly(() => performance.getEntriesByType('navigation')[0])();
  const reopened = navigation?.type === 'reload' || navigation?.type === 'back_forward';
  let visit = '';
  let unsentSource = ''; // Where this visit came from, until the events Worker has saved it.
  let justStarted = false; // Started, but not checked in yet.
  let fromSite = false; // Opened by a View PDF link on this site.
  let checkedIn = false; // The events Worker thinks this tab is on screen.
  let lastInput = Date.now();
  const newVisitListeners = [];
  // Sent with each check-in. When two tabs share a visit, a tab that was just hidden can
  // then only switch off its own check-in, not the one from the tab now on screen.
  const tab = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');

  // "direct", "link:<name>" from ?from=<name>, or the site that linked here.
  function arrivalSource() {
    if (reopened) return 'direct';
    if (/^[a-z0-9-]{1,30}$/.test(fromTag)) return `link:${fromTag}`;
    try {
      const host = new URL(document.referrer).hostname.toLowerCase().replace(/^www\./, '');
      if (host && host !== 'karolsolveskassil.ca' && !host.endsWith('.karolsolveskassil.ca')) return host;
    } catch { /* No referrer, or one that can't be read. */ }
    return 'direct';
  }
  let source = arrivalSource();

  function lastCheckIn() {
    const [time, id] = (localStorage.getItem(checkInKey) || '').split(' ');
    return { time: Number(time) || 0, visit: id };
  }
  const saveCheckIn = () => localStorage.setItem(checkInKey, `${Date.now()} ${visit}`);
  const beenAway = () => Date.now() - lastCheckIn().time > AWAY_MS;

  // Lets a refresh carry on with the same visit. Saved again at every check-in, because Chrome
  // forgets what a page stored if it loaded that page before it was opened.
  function rememberVisit() {
    sessionStorage.setItem(visitKey, visit);
    if (unsentSource) sessionStorage.setItem(sourceKey, unsentSource);
    else sessionStorage.removeItem(sourceKey);
  }
  function startVisit() {
    visit = crypto.randomUUID();
    unsentSource = source;
    source = 'direct'; // Any later visit in this tab is someone coming back to it.
    justStarted = true;
    rememberVisit();
  }
  // A View PDF link passes its visit on (v), so reading there continues the same visit. A copy
  // of that link, opened later or by someone else, starts its own visit instead.
  function clickedOnThisSite() {
    try { if (new URL(document.referrer).origin === location.origin) return true; }
    catch { /* No referrer. */ }
    return lastCheckIn().visit === passedVisit && !beenAway();
  }
  quietly(() => {
    if (trackingOff()) return;
    if (uuidPattern.test(passedVisit) && clickedOnThisSite()) {
      fromSite = true;
      visit = passedVisit;
      rememberVisit();
      saveCheckIn();
    } else {
      visit = sessionStorage.getItem(visitKey) || '';
      unsentSource = sessionStorage.getItem(sourceKey) || '';
      if (!visit) startVisit();
    }
  })();

  function browserId() {
    let id = localStorage.getItem(browserKey);
    if (!id) {
      id = crypto.randomUUID();
      localStorage.setItem(browserKey, id);
    }
    return id;
  }
  // "phone", "tablet" or "computer" for the stats page's device split. Worked out
  // from the screen size and whether the main pointer is touch, not the user agent.
  function deviceType() {
    try {
      if (!matchMedia('(pointer: coarse)').matches) return 'computer';
      return Math.min(screen.width, screen.height) < 600 ? 'phone' : 'tablet';
    } catch { return ''; }
  }

  // ----- Checking in while the tab is on screen and in use -----
  const checkIn = quietly(() => {
    if (trackingOff()) return;
    if (!visit || (!justStarted && beenAway())) {
      startVisit();
      for (const listener of newVisitListeners) listener();
    }
    justStarted = false;
    rememberVisit();
    saveCheckIn();
    const body = { visitId: visit, browserId: browserId(), visible: true, tab };
    if (unsentSource) Object.assign(body, { source: unsentSource, device: deviceType() }); // Once per visit.
    checkedIn = true;
    post('presence', body).then(response => {
      if (!response.ok || body.visitId !== visit) return;
      unsentSource = '';
      rememberVisit();
    }).catch(() => {});
  });
  const leave = quietly(() => {
    if (!checkedIn) return; // Hiding and closing a tab both end up here; one message is enough.
    checkedIn = false;
    send('presence', { visitId: visit, browserId: browserId(), visible: false, tab });
  });
  const onScreen = () => document.visibilityState === 'visible';
  const comeBack = () => {
    lastInput = Date.now();
    checkIn();
  };
  if (onScreen()) checkIn();
  setInterval(() => { if (onScreen() && Date.now() - lastInput < AWAY_MS) checkIn(); }, CHECK_IN_MS);
  document.addEventListener('visibilitychange', () => (onScreen() ? comeBack() : leave()));
  addEventListener('pagehide', leave);
  addEventListener('pageshow', event => { if (event.persisted && !checkedIn) comeBack(); }); // Back button.
  for (const type of ['pointerdown', 'pointermove', 'click', 'keydown', 'wheel', 'scroll', 'touchstart']) {
    addEventListener(type, () => {
      const wasIdle = Date.now() - lastInput >= AWAY_MS;
      lastInput = Date.now();
      if (wasIdle && onScreen()) checkIn();
    }, { capture: true, passive: true });
  }

  return {
    reopened, // This page was refreshed, or reached with the Back or Forward button.
    fromSite,
    visit: () => visit,
    send,
    click: quietly(target => send('', { clickId: crypto.randomUUID(), target })),
    download: quietly(filePath => send('download', { downloadId: crypto.randomUUID(), filePath })),
    // A lesson or page that this visit has on screen.
    view: quietly(panel => { if (visit) send('view', { viewId: crypto.randomUUID(), visitId: visit, panel }); }),
    // Runs when someone comes back to this open page and that starts a new visit.
    onNewVisit: listener => newVisitListeners.push(listener)
  };
})();
