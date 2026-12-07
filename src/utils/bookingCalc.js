function parsePermissions(perms) {
  if (Array.isArray(perms)) return perms;
  if (typeof perms === 'string') {
    try {
      return JSON.parse(perms || '[]');
    } catch (_) {
      return [];
    }
  }
  return [];
}

function getBookingCapabilities({ role, designation, responsibility, permissions } = {}) {
  const roleLower = String(role || '').trim().toLowerCase();
  const desigLower = String(designation || '').trim().toLowerCase();
  const respLower = String(responsibility || '').trim().toLowerCase();
  const perms = parsePermissions(permissions);

  const isMD = ['md', 'admin', 'super_admin'].includes(roleLower) || perms.includes('*');
  const isDedicatedLoanOfficer =
    roleLower === 'loan_officer' ||
    desigLower.startsWith('loan officer');

  const execPrefixes = [
    'sales head',
    'general manager',
    'overall manager',
    'cfo',
    'creator',
    'managing director',
    'executive manager',
    'chief financial officer',
  ];

  const isBookingAuthority =
    isMD ||
    roleLower === 'sales_head' ||
    roleLower === 'general_manager' ||
    perms.includes('booking_manage') ||
    execPrefixes.some((p) => desigLower.startsWith(p) || desigLower.includes(p)) ||
    (!isDedicatedLoanOfficer && (respLower.includes('executive') || respLower.includes('manager')));

  const isLoanOfficer =
    isMD ||
    isDedicatedLoanOfficer ||
    perms.includes('loan_manage');

  const hasRegManage =
    roleLower === 'registration_officer' ||
    perms.includes('registration_manage') ||
    desigLower.startsWith('document writer');

  const regView = isMD || hasRegManage || perms.includes('registration_view');
  const regStart = isMD || hasRegManage || perms.includes('registration_start');
  const regEdit = isMD || hasRegManage || perms.includes('registration_edit');
  const regStatus = isMD || hasRegManage || perms.includes('registration_status');
  const regComplete = isMD || hasRegManage || perms.includes('registration_complete');

  // Verify documents: Booking authority (MD needs explicit booking_manage or *)
  const canVerifyDocs = isBookingAuthority && (roleLower !== 'md' || perms.includes('booking_manage') || perms.includes('*'));

  // View document files: Verifiers, registration staff, MD, or *
  const canViewDocFiles = isMD || canVerifyDocs || regView || regStart || regEdit || regStatus || regComplete;

  return {
    isMD,
    isBookingAuthority,
    isLoanOfficer,
    isRegistrationOfficer: hasRegManage || regStart || regEdit || regStatus || regComplete,
    canVerifyDocs,
    canViewDocFiles,
    regView,
    regStart,
    regEdit,
    regStatus,
    regComplete,
    perms,
  };
}

function isDocComplete(doc) {
  return Boolean(doc && doc.soft?.at && doc.hard?.at && doc.attested?.at);
}

function areDocsComplete(regDocs) {
  const docs = regDocs?.docs || {};
  return isDocComplete(docs.customer) && isDocComplete(docs.witness);
}

function bookingCalc(booking) {
  const b = booking && typeof booking === 'object' ? booking : {};
  const rawItems = Array.isArray(b.items) ? b.items : [];
  const items = rawItems.map((it) => {
    const size = Math.round(Number(it?.size || 0));
    const rate = Math.round(Number(it?.rate || 0));
    return {
      ...it,
      layout: String(it?.layout || '').trim(),
      plotNo: String(it?.plotNo || '').trim(),
      size,
      rate,
      total: size * rate,
    };
  });

  const agreedValue = items.length > 0
    ? items.reduce((sum, it) => sum + (it.total || 0), 0)
    : Math.round(Number(b.agreedValue || 0));

  const advance = Math.round(Number(b.advance || 0));
  const payments = Array.isArray(b.payments) ? b.payments : [];
  const paymentsSum = payments.reduce((sum, p) => sum + Math.round(Number(p?.amount || 0)), 0);
  const paid = advance + paymentsSum;
  const balance = Math.max(0, agreedValue - advance);

  let plan = b.plan ? String(b.plan).trim() : '';
  const isLegacy = !plan;
  if (isLegacy) {
    plan = /loan/i.test(String(b.mode || '')) ? 'loan' : 'cash';
  }

  let downDue = agreedValue;
  if (plan === 'cash') {
    downDue = Math.round(agreedValue);
  } else if (plan === 'offer50') {
    downDue = Math.round(agreedValue * 0.5);
  } else if (plan === 'loan') {
    downDue = Math.round(agreedValue * 0.1);
  } else if (plan === 'scheme5k') {
    const dp = b.downPayment != null && Number(b.downPayment) > 0 ? Math.round(Number(b.downPayment)) : 100000;
    downDue = Math.min(agreedValue, dp);
  }

  const financed = Math.max(0, agreedValue - downDue);
  const downBalance = Math.max(0, downDue - paid);
  const downDone = agreedValue > 0 && paid >= downDue;

  let emiCount = 0;
  let emiAmt = 0;
  let emiLast = 0;
  if (plan === 'scheme5k' && financed > 0) {
    emiCount = Math.ceil(financed / 5000);
    emiAmt = Math.min(5000, financed);
    emiLast = financed - 5000 * (emiCount - 1);
  } else if (plan === 'offer50' && financed > 0) {
    emiCount = Number(b.emi?.months || 0);
    emiAmt = emiCount > 0 ? Math.ceil(financed / emiCount) : 0;
    emiLast = emiCount > 0 ? Math.max(0, financed - emiAmt * (emiCount - 1)) : 0;
  }

  let payReady = false;
  if (isLegacy) {
    payReady = true;
  } else if (plan === 'cash') {
    payReady = agreedValue > 0 && paid >= agreedValue;
  } else if (plan === 'offer50' || plan === 'scheme5k') {
    payReady = downDone;
  } else if (plan === 'loan') {
    payReady = downDone && b.loan?.stage === 'disbursed';
  }

  const docsReady = Boolean(b.regDocs?.readyAt) && areDocsComplete(b.regDocs);
  const regReady = payReady && docsReady;

  return {
    items,
    agreedValue,
    advance,
    balance,
    paid,
    plan,
    isLegacy,
    downDue,
    financed,
    downBalance,
    downDone,
    emiCount,
    emiAmt,
    emiLast,
    payReady,
    docsReady,
    regReady,
  };
}

function validateBookingPayload(body, { requireBookingApproval = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const rawItems = Array.isArray(b.items) ? b.items : [];
  if (rawItems.length < 1 || rawItems.length > 10) {
    return { code: 'ITEMS_INVALID', field: 'items', message: 'Select between 1 and 10 plots.' };
  }
  for (const it of rawItems) {
    if (!String(it?.layout || '').trim() || !String(it?.plotNo || '').trim() || Number(it?.size || 0) <= 0 || Number(it?.rate || 0) <= 0) {
      return { code: 'ITEMS_INVALID', field: 'items', message: 'Every plot needs layout, plot number, size > 0, and rate > 0.' };
    }
  }

  const calc = bookingCalc(b);
  if (!Number.isFinite(calc.advance) || calc.advance < 10000 || calc.advance > 100000) {
    return { code: 'ADVANCE_OUT_OF_RANGE', field: 'advance', message: 'The advance must be between ₹10,000 and ₹1,00,000.' };
  }
  if (calc.advance > calc.agreedValue) {
    return { code: 'ADVANCE_ABOVE_TOTAL', field: 'advance', message: 'Advance cannot exceed agreed plot value.' };
  }
  if (calc.advance > calc.downDue) {
    return { code: 'ADVANCE_ABOVE_SHARE', field: 'advance', message: `Advance cannot exceed the client's down-payment share (₹${calc.downDue}).` };
  }

  if (calc.plan === 'scheme5k') {
    const allVetri = calc.items.every((it) => /vetri\s*nagar/i.test(it.layout));
    if (!allVetri) {
      return { code: 'SCHEME_LAYOUT_ONLY', field: 'plan', message: '5,000 Scheme is allowed only for Vetri Nagar layouts.' };
    }
    const dp = b.downPayment != null && Number(b.downPayment) > 0 ? Math.round(Number(b.downPayment)) : 100000;
    if (dp > calc.agreedValue || calc.advance > dp || calc.emiCount > 60) {
      return { code: 'SCHEME_DOWN_INVALID', field: 'downPayment', message: 'For 5,000 Scheme, down payment must be ≥ advance, ≤ total, and EMI months ≤ 60.' };
    }
  }

  if (!String(b.customerName || '').trim()) {
    return { code: 'NAME_REQUIRED', field: 'customerName', message: 'Customer name is required.' };
  }
  const cleanContact = String(b.contact || '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(cleanContact)) {
    return { code: 'PHONE_INVALID', field: 'contact', message: 'Valid 10-digit mobile number starting with 6–9 is required.' };
  }

  if (requireBookingApproval) {
    if (!b.paymentReceived) {
      return { code: 'PAYMENT_NOT_RECEIVED', field: 'paymentReceived', message: 'Payment received confirmation is required to record booking.' };
    }
    if (!b.approved) {
      return { code: 'APPROVAL_REQUIRED', field: 'approved', message: 'Authority approval is required to record booking.' };
    }
  }

  return { ok: true, calc, cleanContact };
}

function computeVisitStatus(visit) {
  if (!visit) return 'Awaiting decision';
  if (visit.cancelledAt) return 'Cancelled';
  if (visit.closedAt) return 'Lead closed';
  if (visit.registration?.at) return 'Registered · Converted';
  if (visit.decision === 'needs_time') return 'Needs time';
  if (visit.decision === 'declined') return 'Not interested · Follow-up';
  if (visit.decision !== 'go_ahead') return 'Awaiting decision';

  const b = visit.booking;
  if (!b || !b.bookedAt) {
    return b?.confirmedAt ? 'Plot confirmed · Not booked' : 'Ready to book';
  }

  const calc = bookingCalc(b);
  if (calc.regReady) return 'Booked · Ready for Registration';
  if (calc.payReady && !calc.docsReady) return 'Booked · Documents Pending';
  if (calc.plan === 'loan' && b.loan?.stage && b.loan.stage !== 'disbursed') {
    return `Booked · Bank loan · ${b.loan.stage}`;
  }
  if (!calc.downDone) {
    return `Booked · Down payment pending · ₹${calc.downBalance} due`;
  }
  return 'Booked · Documents Pending';
}

module.exports = {
  parsePermissions,
  getBookingCapabilities,
  isDocComplete,
  areDocsComplete,
  bookingCalc,
  validateBookingPayload,
  computeVisitStatus,
};
