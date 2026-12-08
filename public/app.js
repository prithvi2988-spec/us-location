(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const S = {
    code: localStorage.getItem('us-code') || '',
    loggedIn: false,
    ws: null,
    reconnectTimer: null,
    reconnectDelay: 1000,
    tickTimer: null,
    offset: 0,            // server clock minus device clock (ms)
    me: -1,
    meName: '',
    partnerName: '',
    shares: [null, null],
    markers: [null, null],
    mode: 'once',
    watchId: null,
    lastSent: 0,
    map: null,
  };

  const now = () => Date.now() + S.offset;

  // ---------- Helpers ----------
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2800);
  }

  function fmtRemaining(ms) {
    if (ms <= 0) return '0:00';
    const total = Math.ceil(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function timeAgo(ts) {
    const s = Math.max(0, Math.round((now() - ts) / 1000));
    if (s < 45) return 'updated just now';
    const m = Math.round(s / 60);
    if (m < 60) return `updated ${m} min ago`;
    return `updated ${Math.round(m / 60)} h ago`;
  }

  function send(obj) {
    if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
  }

  function showScreen(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  }

  function setConn(ok, text) {
    $('connDot').classList.toggle('on', ok);
    $('connText').textContent = ok ? 'Connected' : (text || 'Reconnecting…');
  }

  // ---------- Map ----------
  function initMap() {
    if (S.map) {
      setTimeout(() => S.map.invalidateSize(), 200);
      return;
    }
    S.map = L.map('map', { zoomControl: false }).setView([20, 0], 2);
    L.control.zoom({ position: 'bottomright' }).addTo(S.map);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap',
    }).addTo(S.map);
  }

  function pinIcon(letter, cls) {
    return L.divIcon({
      className: '',
      html: `<div class="pin ${cls}"><span>${letter}</span></div>`,
      iconSize: [44, 44],
      iconAnchor: [22, 22],
    });
  }

  function renderShare(idx, share) {
    const marker = S.markers[idx];
    if (!share) {
      if (marker) { S.map.removeLayer(marker); S.markers[idx] = null; }
      return;
    }
    const latlng = [share.lat, share.lng];
    if (marker) {
      marker.setLatLng(latlng);
    } else {
      const isMe = idx === S.me;
      const name = (isMe ? S.meName : S.partnerName) || '?';
      S.markers[idx] = L.marker(latlng, {
        icon: pinIcon(name.charAt(0).toUpperCase(), isMe ? 'pin-me' : 'pin-partner'),
        title: name,
        keyboard: false,
      }).addTo(S.map);
    }
  }

  function fitAll() {
    const pts = S.markers.filter(Boolean).map((m) => m.getLatLng());
    if (!pts.length) return;
    if (pts.length === 1) {
      S.map.flyTo(pts[0], Math.max(S.map.getZoom(), 15), { duration: 0.8 });
    } else {
      S.map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 16 });
    }
  }

  // ---------- Geolocation ----------
  function handleGeoError(err) {
    const messages = {
      1: 'Location permission was denied. Allow location access for this app in your phone settings.',
      2: 'Your location is unavailable right now. Make sure GPS is turned on.',
      3: 'Finding your location timed out. Try again.',
    };
    toast(messages[err.code] || 'Could not get your location');
  }

  function startWatching() {
    stopWatching();
    S.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const t = Date.now();
        if (t - S.lastSent < 4000) return;
        S.lastSent = t;
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        send({ type: 'location', lat, lng, accuracy });
      },
      handleGeoError,
      { enableHighAccuracy: true, maximumAge: 3000 }
    );
  }

  function stopWatching() {
    if (S.watchId !== null) {
      navigator.geolocation.clearWatch(S.watchId);
      S.watchId = null;
    }
  }

  function getMinutes() {
    const v = $('duration').value;
    if (v === 'custom') {
      const n = Math.round(Number($('customMinutes').value));
      if (!(n >= 1 && n <= 1440)) {
        toast('Enter between 1 and 1440 minutes');
        return 0;
      }
      return n;
    }
    return Number(v);
  }

  function startShare() {
    const minutes = getMinutes();
    if (!minutes) return;
    if (!navigator.geolocation) {
      toast('Location is not supported on this device');
      return;
    }

    const btn = $('shareBtn');
    btn.disabled = true;
    btn.textContent = 'Locating…';

    const reset = () => { btn.disabled = false; btn.textContent = 'Send my location'; };

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        reset();
        const { latitude: lat, longitude: lng, accuracy } = pos.coords;
        send({ type: 'share:start', mode: S.mode, minutes, lat, lng, accuracy });
        if (S.mode === 'live') {
          S.lastSent = Date.now();
          startWatching();
          toast('Live location shared');
        } else {
          toast('Location sent');
        }
      },
      (err) => { reset(); handleGeoError(err); },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  }

  function stopShare() {
    send({ type: 'share:stop' });
    stopWatching();
  }

  // ---------- UI state ----------
  function updateUI() {
    if (S.me < 0) return;
    const mine = S.shares[S.me];
    const theirs = S.shares[1 - S.me];

    // My card
    $('shareBtn').classList.toggle('hidden', !!mine);
    $('stopBtn').classList.toggle('hidden', !mine);
    if (mine) {
      const left = fmtRemaining(mine.expiresAt - now());
      $('shareInfo').textContent = `${mine.mode === 'live' ? 'Sharing live' : 'Location sent'} · ${left} left`;
      $('shareInfo').classList.add('active');
    } else {
      $('shareInfo').classList.remove('active');
      $('shareInfo').textContent = S.mode === 'live'
        ? 'Live mode updates your position every few seconds until the time runs out.'
        : 'Sends one pin your partner can see until the time runs out.';
    }

    // Partner card
    if (theirs) {
      const live = theirs.mode === 'live';
      $('partnerStatus').innerHTML =
        `<span class="live-dot ${live ? 'on' : ''}"></span>` +
        `${live ? 'Live' : 'Location sent'} · ${fmtRemaining(theirs.expiresAt - now())} left · ${timeAgo(theirs.ts)}`;
      $('centerPartner').disabled = false;
    } else {
      $('partnerStatus').textContent = 'Not sharing right now';
      $('centerPartner').disabled = true;
    }
  }

  function tick() {
    if (!S.loggedIn || S.me < 0) return;

    // Expire locally in case the server message is slightly late
    const mine = S.shares[S.me];
    if (mine && mine.expiresAt - now() <= 0) {
      S.shares[S.me] = null;
      stopWatching();
      renderShare(S.me, null);
    }
    const theirs = S.shares[1 - S.me];
    if (theirs && theirs.expiresAt - now() <= 0) {
      S.shares[1 - S.me] = null;
      renderShare(1 - S.me, null);
    }
    updateUI();
  }

  // ---------- Messages ----------
  function onMessage(msg) {
    if (msg.now) S.offset = msg.now - Date.now();

    switch (msg.type) {
      case 'hello': {
        S.me = msg.me;
        S.meName = msg.name;
        S.partnerName = msg.partner;
        $('meName').textContent = msg.name;
        $('partnerName').textContent = msg.partner;
        $('partnerAvatar').textContent = msg.partner.charAt(0).toUpperCase();
        setConn(true);
        break;
      }

      case 'share': {
        const wasActive = !!S.shares[msg.who];
        S.shares[msg.who] = msg.share;
        renderShare(msg.who, msg.share);

        if (msg.who === S.me) {
          if (!msg.share) stopWatching();
        } else if (msg.share && !wasActive) {
          fitAll();
          toast(`${msg.name} shared their location`);
        }
        updateUI();
        break;
      }
    }
  }

  // ---------- Connection ----------
  function connect() {
    clearTimeout(S.reconnectTimer);
    if (S.ws && (S.ws.readyState === WebSocket.CONNECTING || S.ws.readyState === WebSocket.OPEN)) return;

    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    S.ws = ws;
    setConn(false, 'Connecting');

    ws.onopen = () => {
      S.reconnectDelay = 1000;
      ws.send(JSON.stringify({ type: 'auth', code: S.code }));
    };

    ws.onmessage = (e) => {
      try { onMessage(JSON.parse(e.data)); } catch { /* ignore malformed */ }
    };

    ws.onclose = (e) => {
      setConn(false);
      if (e.code === 4001) return logout('Your code was rejected. Please sign in again.');
      if (!S.loggedIn) return;
      S.reconnectTimer = setTimeout(connect, S.reconnectDelay);
      S.reconnectDelay = Math.min(S.reconnectDelay * 2, 15000);
    };
  }

  // ---------- Session ----------
  function enterApp() {
    S.loggedIn = true;
    showScreen('app');
    initMap();
    connect();
    if (!S.tickTimer) S.tickTimer = setInterval(tick, 1000);
    updateUI();
  }

  function logout(message) {
    S.loggedIn = false;
    S.code = '';
    localStorage.removeItem('us-code');
    stopWatching();
    if (S.ws) { S.ws.onclose = null; S.ws.close(); S.ws = null; }
    S.shares = [null, null];
    S.markers.forEach((m) => { if (m && S.map) S.map.removeLayer(m); });
    S.markers = [null, null];
    showScreen('login');
    $('loginError').textContent = message || '';
  }

  // ---------- Events ----------
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('code').value.trim();
    $('loginError').textContent = '';
    try {
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (!r.ok) throw new Error('bad code');
      S.code = code;
      localStorage.setItem('us-code', code);
      $('code').value = '';
      enterApp();
    } catch {
      $('loginError').textContent = 'That code isn’t right. Try again.';
    }
  });

  $('shareBtn').addEventListener('click', startShare);
  $('stopBtn').addEventListener('click', stopShare);

  $('centerPartner').addEventListener('click', () => {
    const m = S.markers[1 - S.me];
    if (m) S.map.flyTo(m.getLatLng(), 16, { duration: 0.8 });
  });

  $('duration').addEventListener('change', (e) => {
    $('customField').classList.toggle('hidden', e.target.value !== 'custom');
  });

  document.querySelectorAll('#modeSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      S.mode = btn.dataset.mode;
      document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('active', b === btn));
      updateUI();
    });
  });

  $('logoutBtn').addEventListener('click', () => {
    if (confirm('Sign out on this device?')) logout();
  });

  // iOS suspends connections in the background. Reconnect when the app returns.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !S.loggedIn) return;
    if (!S.ws || S.ws.readyState !== WebSocket.OPEN) {
      S.reconnectDelay = 1000;
      connect();
    }
    if (S.map) S.map.invalidateSize();
  });

  // Service worker (enables install + basic offline shell)
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  // Auto sign-in if this device already has the code
  if (S.code) enterApp();
})();
