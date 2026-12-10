/**
 * Reconnect analysis rules (shared with Lena CRM Call Logs -> Employee summary).
 * A case is one employee + one customer number + one IST day:
 * 1. A MISSED call opens the case. More missed calls while open are only counted as missed calls.
 * 2. An OUTGOING call while the case is open is an attempt (answered or not).
 * 3. A connected call (INCOMING or OUTGOING with duration >= 1s) while open is a successful reconnect and closes the case.
 * 4. A MISSED call after that opens a new case.
 * 5. A case still open at the end is pending.
 * Always: uniqueCustomers = successful + pending.
 */
function analyzeReconnects(rows, { staffKeyOf, phoneKeyOf, dayKeyOf } = {}) {
  const getStaff = staffKeyOf || ((l) => String(l.staffId));
  const getPhone = phoneKeyOf || ((l) => {
    const d = String(l.phoneNumber || '').replace(/\D/g, '');
    return d.length > 10 ? d.slice(-10) : d;
  });
  const getDay = dayKeyOf || ((l) => new Date(l.callTimestamp).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }));

  const toMs = (raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.getTime();
    const s = String(raw || '').trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
      const p = Date.parse(s.replace(' ', 'T') + 'Z');
      if (!Number.isNaN(p)) return p;
    }
    const p = Date.parse(s);
    return Number.isNaN(p) ? 0 : p;
  };

  const sorted = (Array.isArray(rows) ? rows.slice() : []).sort((a, b) => {
    const ta = toMs(a.callTimestamp);
    const tb = toMs(b.callTimestamp);
    if (ta !== tb) return ta - tb;
    const ma = String(a.callType || '').toUpperCase() === 'MISSED' ? 0 : 1;
    const mb = String(b.callType || '').toUpperCase() === 'MISSED' ? 0 : 1;
    if (ma !== mb) return ma - mb;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const byStaff = {};
  const ensureStaff = (sk) => {
    if (!byStaff[sk]) {
      byStaff[sk] = { uniqueCustomers: 0, attempts: 0, successful: 0, pending: 0 };
    }
    return byStaff[sk];
  };

  const cases = new Map(); // `${sk}|${pk}|${dk}` -> { staffKey, open }

  for (const row of sorted) {
    const sk = getStaff(row);
    const pk = getPhone(row);
    const dk = getDay(row);
    if (!sk || !pk || !dk) continue;

    const st = ensureStaff(sk);
    const caseKey = `${sk}|${pk}|${dk}`;
    let c = cases.get(caseKey);
    if (!c) {
      c = { staffKey: sk, open: false };
      cases.set(caseKey, c);
    }

    const type = String(row.callType || '').toUpperCase();
    const dur = Number(row.durationSeconds || 0);

    if (type === 'MISSED') {
      if (!c.open) {
        c.open = true;
      }
    } else if (c.open) {
      if (type === 'OUTGOING') {
        st.attempts += 1;
      }
      if ((type === 'INCOMING' || type === 'OUTGOING') && dur >= 1) {
        st.successful += 1;
        c.open = false;
      }
    }
  }

  for (const c of cases.values()) {
    if (c.open) {
      ensureStaff(c.staffKey).pending += 1;
    }
  }

  for (const sk of Object.keys(byStaff)) {
    byStaff[sk].uniqueCustomers = byStaff[sk].successful + byStaff[sk].pending;
  }

  return { byStaff };
}

module.exports = { analyzeReconnects };
