/* Browser app: Run Xirsys channel bandwidth report and render results. */

(function () {
  const $ = (id) => document.getElementById(id);
  const baseUrlEl = $("baseUrl");
  const identEl = $("ident");
  const secretEl = $("secret");
  const gsEl = $("gs");
  const geEl = $("ge");
  const runBtn = $("runBtn");
  const stopBtn = $("stopBtn");
  const csvBtn = $("csvBtn");
  const progressPill = $("progressPill");
  const rangePill = $("rangePill");
  const countPill = $("countPill");
  const errorsPill = $("errorsPill");
  const resultsBody = $("resultsBody");
  const corsWarn = $("corsWarn");
  const logEl = $("log");

  // Defaults for date inputs: last full month
  initDefaultDates();

  let abortController = null;
  let results = [];
  let sortKey = "bytes";
  let sortDir = -1; // -1 desc, 1 asc

  function log(msg) {
    const time = new Date().toISOString();
    logEl.textContent += `[${time}] ${msg}\n`;
    logEl.scrollTop = logEl.scrollHeight;
  }

  function toYMD(date) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, "0");
    const d = String(date.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function initDefaultDates() {
    const now = new Date();
    const firstOfThisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const endOfPrevMonth = new Date(firstOfThisMonth.getTime() - 24 * 3600 * 1000);
    const startOfPrevMonth = new Date(Date.UTC(endOfPrevMonth.getUTCFullYear(), endOfPrevMonth.getUTCMonth(), 1));
    gsEl.value = toYMD(startOfPrevMonth);
    geEl.value = toYMD(endOfPrevMonth);
    updateRangePill();
  }

  function updateRangePill() {
    rangePill.textContent = `${gsEl.value}..${geEl.value}`;
  }

  function b64(s) {
    return btoa(unescape(encodeURIComponent(s)));
  }

  async function getJSON(url, authHeader, signal) {
    const res = await fetch(url, { headers: { Authorization: authHeader, "Content-Type": "application/json" }, signal });
    if (!res.ok) {
      throw new Error(`${res.status} ${res.statusText} for ${url}`);
    }
    return res.json();
  }

  // Walk _ns tree to get channel paths
  async function getAllChannels(base, authHeader, signal) {
    const data = await getJSON(`${base}/_ns?depth=1`, authHeader, signal);
    const root = data?.v ?? data;
    const channels = [];
    function walk(node, prefix = "") {
      if (!node) return;
      if (Array.isArray(node)) {
        for (const item of node) {
          if (typeof item === "string") {
            channels.push(prefix ? `${prefix}/${item}` : item);
          } else if (item && typeof item === "object") {
            walk(item, prefix);
          }
        }
        return;
      }
      if (typeof node === "object") {
        for (const [key, val] of Object.entries(node)) {
          const path = prefix ? `${prefix}/${key}` : key;
          channels.push(path);
          if (val && typeof val === "object") walk(val, path);
        }
      }
    }
    walk(root);
    return [...new Set(channels)].sort();
  }

  async function getTotalBytesFor(base, channelPath, measurement, gs, ge, authHeader, signal) {
    const url = `${base}/_stats/${encodeURIComponent(channelPath)}?l=${encodeURIComponent(measurement)}&gs=${gs.replaceAll("-", ":")}&ge=${ge.replaceAll("-", ":")}`;
    const json = await getJSON(url, authHeader, signal);
    return json?.v?.sum || 0;
  }

  async function getSessionCount(base, channelPath, measurement, gs, ge, authHeader, signal) {
    const url = `${base}/_stats/${encodeURIComponent(channelPath)}?l=${encodeURIComponent(measurement)}&gs=${gs.replaceAll("-", ":")}&ge=${ge.replaceAll("-", ":")}`;
    const json = await getJSON(url, authHeader, signal);
    return json?.v?.count || 0; // count for session reports
  }

  function formatGB(x) {
    return `${(x / 1e9).toFixed(3)} GB`;
  }

  function setRunning(running) {
    runBtn.disabled = running;
    stopBtn.disabled = !running;
    csvBtn.disabled = running || results.length === 0;
    progressPill.textContent = running ? "Running..." : "Idle";
  }

  function setCounts(total, errors) {
    countPill.textContent = `${total} channels`;
    errorsPill.textContent = `${errors} errors`;
  }

  function renderTable() {
    // sort
    const sorted = [...results].sort((a, b) => {
      const av = a[sortKey] ?? 0;
      const bv = b[sortKey] ?? 0;
      if (av === bv) return 0;
      return av > bv ? sortDir : -sortDir;
    });
    resultsBody.innerHTML = "";
    for (const r of sorted) {
      const tr = document.createElement("tr");
      const errorText = r.error ? String(r.error) : "";
      tr.innerHTML = `
        <td class="mono">${escapeHtml(r.channel)}</td>
        <td class="mono">${formatGB(r.bytes)}</td>
        <td class="mono">${formatGB(r.recv)}</td>
        <td class="mono">${formatGB(r.sent)}</td>
        <td class="mono">${r.turnSessions ?? 0}</td>
        <td class="mono">${r.stunSessions ?? 0}</td>
        <td class="mono" title="${escapeHtml(errorText)}">${escapeHtml(errorText)}</td>
      `;
      resultsBody.appendChild(tr);
    }
    csvBtn.disabled = results.length === 0;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function toCsv(rows) {
    const header = ["channel", "bytes", "recv", "sent", "turnSessions", "stunSessions", "error"];
    const lines = [header.join(",")];
    for (const r of rows) {
      const vals = [r.channel, r.bytes, r.recv, r.sent, r.turnSessions ?? 0, r.stunSessions ?? 0, r.error || ""].map((v) => {
        const s = String(v ?? "");
        return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      });
      lines.push(vals.join(","));
    }
    return lines.join("\n");
  }

  function download(filename, text) {
    const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function run() {
    setRunning(true);
    corsWarn.style.display = "none";
    logEl.textContent = "";
    results = [];
    renderTable();
    setCounts(0, 0);

    const base = baseUrlEl.value.replace(/\/$/, "");
    const ident = identEl.value.trim();
    const secret = secretEl.value.trim();
    const gs = gsEl.value; // yyyy-mm-dd
    const ge = geEl.value; // yyyy-mm-dd

    if (!base || !ident || !secret || !gs || !ge) {
      setRunning(false);
      alert("Please fill Base URL, Ident, Secret, Start and End dates.");
      return;
    }

    abortController = new AbortController();
    const signal = abortController.signal;
    const auth = "Basic " + b64(`${ident}:${secret}`);

    try {
      log("Fetching channel namespaces...");
      const channels = await getAllChannels(base, auth, signal);
      log(`Found ${channels.length} channel paths.`);
      setCounts(channels.length, 0);

      const queue = channels.slice();
      const limit = 10; // hardcoded concurrency
      let errorCount = 0;

      async function worker() {
        while (!signal.aborted && queue.length) {
          const ch = queue.shift();
          try {
            const [recv, sent, turnSess, stunSess] = await Promise.all([
              getTotalBytesFor(base, ch, "turn:recv", gs, ge, auth, signal),
              getTotalBytesFor(base, ch, "turn:sent", gs, ge, auth, signal),
              getSessionCount(base, ch, "turn:session", gs, ge, auth, signal),
              getSessionCount(base, ch, "stun:session", gs, ge, auth, signal),
            ]);
            results.push({ channel: ch, bytes: recv + sent, recv, sent, turnSessions: turnSess, stunSessions: stunSess });
          } catch (e) {
            errorCount += 1;
            results.push({ channel: ch, bytes: 0, recv: 0, sent: 0, turnSessions: 0, stunSessions: 0, error: e.message || String(e) });
          }
          if (results.length % 10 === 0) renderTable();
        }
      }

      await Promise.all([...Array(limit)].map(worker));

      // After all
      results.sort((a, b) => b.bytes - a.bytes);
      renderTable();
      setCounts(channels.length, errorCount);
      log("Done.");
    } catch (err) {
      if (err?.name === "AbortError") {
        log("Aborted.");
      } else if (err?.message && /Failed to fetch|CORS/i.test(err.message)) {
        corsWarn.style.display = "inline-flex";
        log("Request blocked by CORS.");
      } else {
        log("Failed: " + (err?.message || String(err)));
      }
    } finally {
      setRunning(false);
      abortController = null;
    }
  }

  function stop() {
    if (abortController) {
      abortController.abort();
    }
  }

  // Events
  runBtn.addEventListener("click", run);
  stopBtn.addEventListener("click", stop);
  csvBtn.addEventListener("click", () => {
    const sorted = [...results].sort((a, b) => b.bytes - a.bytes);
    const csv = toCsv(sorted);
    const gs = gsEl.value.replaceAll("-", "");
    const ge = geEl.value.replaceAll("-", "");
    download(`xirsys-channel-bandwidth-${gs}-${ge}.csv`, csv);
  });
  gsEl.addEventListener("change", updateRangePill);
  geEl.addEventListener("change", updateRangePill);

  // Sort handlers
  for (const th of document.querySelectorAll("th[data-sort]")) {
    th.addEventListener("click", () => {
      const key = th.getAttribute("data-sort");
      if (sortKey === key) sortDir = -sortDir; else { sortKey = key; sortDir = key === "channel" ? 1 : -1; }
      renderTable();
    });
  }
})();
