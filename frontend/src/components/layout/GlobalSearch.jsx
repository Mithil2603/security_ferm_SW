import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Search, X, FileText, Users, UserSquare2, Building2, BookOpen,
  Scale, Wallet, BarChart3, CalendarRange, Landmark, Receipt,
  ClipboardList, CalendarCheck, Banknote, Settings, CreditCard,
  Plus, CornerDownLeft, Loader2, ArrowRight
} from 'lucide-react';
import api from '../../services/api';
import { useAuth } from '../../context/AuthContext';

const COMMANDS = [
  { id: 'cmd-invoices', label: 'Client Invoices', code: 'inv', path: '/invoices', icon: FileText, hint: 'View & search all client invoices', tags: 'invoice invoices client bill billing', permission: 'manage_invoices', roles: ['admin', 'accountant'] },
  { id: 'cmd-new-invoice', label: 'Create Client Invoice', code: '+inv', path: '/invoices?action=create', icon: Plus, hint: 'Open single bill generator', tags: 'new invoice create bill generate', permission: 'manage_invoices', roles: ['admin', 'accountant'] },
  { id: 'cmd-clients', label: 'Clients & Sites', code: 'cli', path: '/clients', icon: Users, hint: 'Manage clients, contracts & sites', tags: 'client clients customer party parties', permission: 'manage_invoices', roles: ['admin', 'manager'] },
  { id: 'cmd-party-ledger', label: 'Client / Party Ledger', code: 'cl', path: '/party-ledger', icon: BookOpen, hint: 'Client account statement (Dr/Cr)', tags: 'party ledger client statement debtor', permission: ['manage_invoices', 'view_reports'], roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-fy-reports', label: 'FY Reports Hub', code: 'fy', path: '/fy-reports', icon: CalendarRange, hint: 'Financial Year overview, Day Book, Cash & Tax', tags: 'financial year fy reports year end close', permission: ['view_reports', 'view_balance_sheet', 'view_pl_account'], roles: ['admin', 'accountant'] },
  { id: 'cmd-opening-bal', label: 'Opening Balances Setup', code: 'ob', path: '/fy-reports?tab=opening', icon: Scale, hint: 'Set initial Dr/Cr opening balances', tags: 'opening balance tally dr cr setup', permission: ['view_reports', 'manage_vouchers'], roles: ['admin', 'accountant'] },
  { id: 'cmd-debtors-creditors', label: 'Debtors & Creditors FY Summary', code: 'dc', path: '/fy-reports?tab=parties', icon: Users, hint: 'FY summary & Balance Confirmation PDF', tags: 'debtors creditors outstandings confirmation', permission: ['view_reports', 'view_balance_sheet'], roles: ['admin', 'accountant'] },
  { id: 'cmd-trial-bal', label: 'Trial Balance', code: 'tb', path: '/trial-balance', icon: Scale, hint: 'FY Trial Balance (Opening / Tx / Closing)', tags: 'trial balance closing opening', permission: ['view_balance_sheet', 'view_reports'], roles: ['admin', 'accountant'] },
  { id: 'cmd-pl', label: 'Profit & Loss Account', code: 'pl', path: '/pl-account', icon: Wallet, hint: 'FY Income, Payroll & Expense P&L', tags: 'profit loss p&l income expenses', permission: 'view_pl_account', roles: ['admin'] },
  { id: 'cmd-bs', label: 'Balance Sheet', code: 'bs', path: '/balance-sheet', icon: BarChart3, hint: 'Assets, Liabilities & Capital statement', tags: 'balance sheet assets liabilities capital', permission: 'view_balance_sheet', roles: ['admin', 'accountant'] },
  { id: 'cmd-vouchers', label: 'Vouchers & Journal Entries', code: 'vch', path: '/vouchers', icon: BookOpen, hint: 'Journal, Contra, Receipt, Payment vouchers', tags: 'voucher vouchers journal contra debit credit note', permission: ['view_vouchers', 'create_vouchers', 'manage_vouchers'], roles: ['admin', 'accountant'] },
  { id: 'cmd-payments', label: 'Bank & Payments', code: 'pay', path: '/payments', icon: CreditCard, hint: 'Client receipts, vendor & salary payments', tags: 'bank payment receipt vendor salary', permission: ['manage_invoices', 'manage_expenses', 'manage_payroll', 'manage_vouchers'], roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-ledgers', label: 'Ledgers & Groups', code: 'led', path: '/ledgers', icon: ClipboardList, hint: 'Manage Tally ledger accounts & groups', tags: 'ledger ledgers groups account', permission: ['view_vouchers', 'manage_vouchers', 'manage_bank_accounts'], roles: ['admin', 'accountant'] },
  { id: 'cmd-pb', label: 'Purchase Bills', code: 'pb', path: '/purchase-orders', icon: ClipboardList, hint: 'Vendor purchase bills & orders', tags: 'purchase bill po order', permission: 'manage_expenses', roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-vendors', label: 'Vendors', code: 'ven', path: '/vendors', icon: Building2, hint: 'Suppliers & vendor documents', tags: 'vendor vendors supplier', permission: 'manage_expenses', roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-vendor-ledger', label: 'Vendor Ledger', code: 'vl', path: '/vendor-ledger', icon: BookOpen, hint: 'Vendor payable statement', tags: 'vendor ledger creditor statement', permission: ['manage_expenses', 'view_reports'], roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-employees', label: 'Employees / Guards', code: 'emp', path: '/employees', icon: UserSquare2, hint: 'Staff roster, ID cards & documents', tags: 'employee employees guard staff roster', permission: 'manage_employees', roles: ['admin', 'manager'] },
  { id: 'cmd-attendance', label: 'Attendance', code: 'att', path: '/attendance', icon: CalendarCheck, hint: 'Monthly muster roll & duty days', tags: 'attendance muster duty days', permission: 'manage_employees', roles: ['admin', 'manager', 'accountant'] },
  { id: 'cmd-payroll', label: 'Payroll & Salary', code: 'sal', path: '/payroll', icon: Banknote, hint: 'Run monthly payroll & salary slips', tags: 'payroll salary payslip wages', permission: 'manage_payroll', roles: ['admin', 'accountant'] },
  { id: 'cmd-expenses', label: 'Expenses', code: 'exp', path: '/expenses', icon: Receipt, hint: 'Track operating & vendor expenses', tags: 'expense expenses bills', permission: 'manage_expenses', roles: ['admin', 'accountant', 'manager'] },
  { id: 'cmd-gst', label: 'GST Compliance', code: 'gst', path: '/gst-compliance', icon: FileText, hint: 'GSTR-1, GSTR-3B & HSN summary', tags: 'gst gstr1 gstr3b tax filing', permission: 'manage_payroll', roles: ['admin', 'accountant'] },
  { id: 'cmd-settings', label: 'Settings', code: 'set', path: '/settings', icon: Settings, hint: 'Agency profile, logo, bank & backups', tags: 'settings agency logo bank backup', permission: 'manage_settings', roles: ['admin'] },
];

const fmtMoney = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

export default function GlobalSearch() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [queryText, setQueryText] = useState('');
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const mobileInputRef = useRef(null);

  const userPerms = useMemo(() => {
    if (!user) return [];
    if (Array.isArray(user.permissions)) return user.permissions;
    if (typeof user.permissions === 'string') {
      try { return JSON.parse(user.permissions || '[]'); } catch (_) { return []; }
    }
    return [];
  }, [user]);

  const hasAccess = (item) => {
    if (!user) return false;
    if (user.role === 'admin' || userPerms.includes('*')) return true;
    if (item.permission) {
      return Array.isArray(item.permission)
        ? item.permission.some((p) => userPerms.includes(p))
        : userPerms.includes(item.permission);
    }
    return item.roles ? item.roles.includes(user.role) : false;
  };

  const allowedCommands = useMemo(() => COMMANDS.filter(hasAccess), [user, userPerms]);

  // Parse smart command intent:
  //   ">tb"        -> commands-only mode filtering by "tb"
  //   "/inv"       -> code lookup ("inv")
  //   "inv abc"    -> intent = 'invoice', entityTerm = 'abc'
  //   "invoice abc"-> intent = 'invoice', entityTerm = 'abc'
  //   "bill abc"   -> intent = 'invoice', entityTerm = 'abc'
  //   "ledger abc" -> intent = 'ledger', entityTerm = 'abc'
  const parsedQuery = useMemo(() => {
    const trimmed = queryText.trim();
    if (!trimmed) return { commandsOnly: false, cmdQuery: '', entityTerm: '', intent: null };
    if (trimmed.startsWith('>')) {
      return { commandsOnly: true, cmdQuery: trimmed.slice(1).trim().toLowerCase(), entityTerm: '', intent: null };
    }
    const noSlash = trimmed.startsWith('/') ? trimmed.slice(1).trim() : trimmed;
    const invMatch = noSlash.match(/^(?:inv|invoice|invoices|bill)\s+(.+)$/i);
    if (invMatch) {
      return { commandsOnly: false, cmdQuery: noSlash.toLowerCase(), entityTerm: invMatch[1].trim(), intent: 'invoice' };
    }
    const ledMatch = noSlash.match(/^(?:cl|vl|ld|led|ledger)\s+(.+)$/i);
    if (ledMatch) {
      return { commandsOnly: false, cmdQuery: noSlash.toLowerCase(), entityTerm: ledMatch[1].trim(), intent: 'ledger' };
    }
    return { commandsOnly: false, cmdQuery: noSlash.toLowerCase(), entityTerm: trimmed, intent: null };
  }, [queryText]);

  // Matched commands list
  const matchedCommands = useMemo(() => {
    const q = parsedQuery.cmdQuery;
    if (!q) return allowedCommands.slice(0, 8); // default top quick commands when empty

    const exactCode = [];
    const startsWith = [];
    const fuzzy = [];

    allowedCommands.forEach((cmd) => {
      const code = cmd.code.toLowerCase();
      const label = cmd.label.toLowerCase();
      const tags = cmd.tags.toLowerCase();
      if (code === q) exactCode.push(cmd);
      else if (code.startsWith(q) || label.startsWith(q)) startsWith.push(cmd);
      else if (label.includes(q) || tags.includes(q) || cmd.hint.toLowerCase().includes(q)) fuzzy.push(cmd);
    });

    const dynamic = [];
    if (parsedQuery.intent === 'invoice' && parsedQuery.entityTerm && hasAccess(COMMANDS[0])) {
      dynamic.push({
        id: 'dyn-inv-filter',
        label: `Client Invoices matching "${parsedQuery.entityTerm}"`,
        code: 'enter',
        path: `/invoices?search=${encodeURIComponent(parsedQuery.entityTerm)}`,
        icon: FileText,
        hint: 'Go directly to filtered Invoices page',
      });
    }

    return [...dynamic, ...exactCode, ...startsWith, ...fuzzy].slice(0, parsedQuery.commandsOnly ? 12 : 6);
  }, [allowedCommands, parsedQuery]);

  // Global keyboard shortcut (Ctrl+K / Cmd+K or '/')
  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      const isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(true);
        setTimeout(() => inputRef.current?.focus(), 10);
      } else if (e.key === '/' && !isEditable) {
        e.preventDefault();
        setOpen(true);
        setTimeout(() => inputRef.current?.focus(), 10);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Close on outside click
  useEffect(() => {
    const onMouseDown = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Fetch DB results (debounced 180ms)
  useEffect(() => {
    const term = parsedQuery.entityTerm;
    if (parsedQuery.commandsOnly || !term || term.length < 1) {
      setResults(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await api.get(`/search?q=${encodeURIComponent(term)}`);
        if (!cancelled && res?.success) {
          setResults(res.data);
        }
      } catch (_) {
        if (!cancelled) setResults(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 180);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [parsedQuery.entityTerm, parsedQuery.commandsOnly]);

  // Build unified navigable flat items for keyboard ↑/↓/Enter
  const flatItems = useMemo(() => {
    const list = [];
    const pushItem = (item) => list.push(item);

    const addInvoiceItems = () => {
      (results?.invoices || []).forEach((inv) => {
        pushItem({
          key: `inv-${inv.id}`,
          section: 'Invoices',
          title: `${inv.invoice_number} · ${inv.client_name}`,
          subtitle: `${inv.invoice_date || ''} · ${fmtMoney(inv.final_amount)} · ${(inv.status || '').replace('_', ' ')}`,
          badge: Number(inv.payment_due) > 0 ? `Due ${fmtMoney(inv.payment_due)}` : 'Paid',
          badgeClass: Number(inv.payment_due) > 0 ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700',
          icon: FileText,
          path: `/invoices?search=${encodeURIComponent(inv.invoice_number)}&view=${inv.id}`,
        });
      });
    };

    const addClientItems = () => {
      (results?.clients || []).forEach((c) => {
        pushItem({
          key: `cli-${c.id}`,
          section: 'Clients',
          title: c.name,
          subtitle: [c.city, c.phone, c.gst_number].filter(Boolean).join(' · ') || 'Client',
          icon: Users,
          path: `/clients?search=${encodeURIComponent(c.name)}`,
          actions: [
            { label: 'Invoices', path: `/invoices?client_id=${c.id}&search=${encodeURIComponent(c.name)}` },
            { label: 'Ledger', path: `/account-ledger?type=client&id=${c.id}` },
          ],
        });
      });
    };

    const addLedgerItems = () => {
      (results?.ledgers || []).forEach((l) => {
        pushItem({
          key: `led-${l.party_type}-${l.id}`,
          section: 'Ledgers & Accounts',
          title: l.name,
          subtitle: l.group_name || 'Ledger',
          icon: l.party_type === 'bank_account' ? Landmark : BookOpen,
          path: `/account-ledger?type=${l.party_type}&id=${l.id}`,
        });
      });
    };

    // Prioritize section order based on intent
    if (parsedQuery.intent === 'invoice') {
      addInvoiceItems();
      addClientItems();
    } else if (parsedQuery.intent === 'ledger') {
      addClientItems();
      addLedgerItems();
      addInvoiceItems();
    } else {
      matchedCommands.forEach((cmd) => {
        pushItem({
          key: cmd.id,
          section: queryText.trim() ? 'Commands' : 'Quick Commands',
          title: cmd.label,
          subtitle: cmd.hint,
          code: cmd.code,
          icon: cmd.icon,
          path: cmd.path,
        });
      });
      if (!parsedQuery.commandsOnly) {
        addInvoiceItems();
        addClientItems();
      }
    }

    if (!parsedQuery.commandsOnly) {
      if (parsedQuery.intent === 'invoice' || parsedQuery.intent === 'ledger') {
        matchedCommands.forEach((cmd) => {
          pushItem({
            key: cmd.id,
            section: 'Commands',
            title: cmd.label,
            subtitle: cmd.hint,
            code: cmd.code,
            icon: cmd.icon,
            path: cmd.path,
          });
        });
      }

      if (parsedQuery.intent !== 'ledger') addLedgerItems();

      (results?.vendors || []).forEach((v) => {
        const displayName = v.display_name || v.name;
        pushItem({
          key: `ven-${v.id}`,
          section: 'Vendors',
          title: displayName,
          subtitle: [v.vendor_code, v.tax_id].filter(Boolean).join(' · ') || 'Vendor',
          icon: Building2,
          path: `/vendors?search=${encodeURIComponent(displayName)}`,
          actions: [
            { label: 'Ledger', path: `/account-ledger?type=vendor&id=${v.id}` },
          ],
        });
      });

      (results?.employees || []).forEach((emp) => {
        pushItem({
          key: `emp-${emp.id}`,
          section: 'Employees',
          title: emp.full_name,
          subtitle: [emp.employee_id, emp.designation, emp.phone].filter(Boolean).join(' · '),
          icon: UserSquare2,
          path: `/employees?search=${encodeURIComponent(emp.full_name)}`,
        });
      });

      (results?.purchase_bills || []).forEach((po) => {
        pushItem({
          key: `pb-${po.id}`,
          section: 'Purchase Bills',
          title: `${po.bill_no}${po.vendor_name ? ` · ${po.vendor_name}` : ''}`,
          subtitle: `${po.po_date || ''} · ${fmtMoney(po.total_amount)}`,
          icon: ClipboardList,
          path: '/purchase-orders',
        });
      });

      (results?.vouchers || []).forEach((v) => {
        pushItem({
          key: `vch-${v.id}`,
          section: 'Vouchers',
          title: `${v.voucher_number}${v.party_name ? ` · ${v.party_name}` : ''}`,
          subtitle: `${v.voucher_date || ''} · ${(v.voucher_type || '').replace(/_/g, ' ')} · ${fmtMoney(v.amount)}`,
          icon: BookOpen,
          path: '/vouchers',
        });
      });
    }

    return list;
  }, [matchedCommands, results, parsedQuery, queryText]);

  useEffect(() => {
    setActiveIndex(0);
  }, [flatItems.length, queryText]);

  const goToPath = (path) => {
    setOpen(false);
    setMobileOpen(false);
    setQueryText('');
    navigate(path);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') {
      setOpen(false);
      setMobileOpen(false);
      inputRef.current?.blur();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (flatItems.length > 0) setActiveIndex((i) => (i + 1) % flatItems.length);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (flatItems.length > 0) setActiveIndex((i) => (i - 1 + flatItems.length) % flatItems.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const target = flatItems[activeIndex] || flatItems[0];
      if (target) goToPath(target.path);
    }
  };

  // Group flatItems by section preserving order
  const sections = useMemo(() => {
    const map = new Map();
    flatItems.forEach((item, idx) => {
      if (!map.has(item.section)) map.set(item.section, []);
      map.get(item.section).push({ ...item, flatIdx: idx });
    });
    return [...map.entries()];
  }, [flatItems]);

  const renderDropdown = () => (
    <div className="bg-white rounded-2xl shadow-2xl shadow-slate-900/25 border border-slate-200 overflow-hidden z-50 animate-fade-in">
      {/* Helpful command strip */}
      <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
        <div className="flex flex-wrap items-center gap-2">
          <span>Commands:</span>
          <button type="button" onClick={() => setQueryText('inv ')} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-slate-700 hover:border-teal-400 cursor-pointer">inv &lt;client&gt;</button>
          <button type="button" onClick={() => setQueryText('+inv')} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-slate-700 hover:border-teal-400 cursor-pointer">+inv</button>
          <button type="button" onClick={() => setQueryText('fy')} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-slate-700 hover:border-teal-400 cursor-pointer">fy</button>
          <button type="button" onClick={() => setQueryText('ob')} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-slate-700 hover:border-teal-400 cursor-pointer">ob</button>
          <button type="button" onClick={() => setQueryText('>')} className="px-1.5 py-0.5 rounded bg-white border border-slate-200 font-mono text-slate-700 hover:border-teal-400 cursor-pointer">&gt; all</button>
        </div>
        {loading && <Loader2 className="w-3.5 h-3.5 animate-spin text-teal-600 shrink-0" />}
      </div>

      <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-100">
        {sections.length === 0 ? (
          <div className="py-10 px-4 text-center text-sm text-slate-400">
            {loading ? 'Searching...' : `No results or commands matching "${queryText}"`}
          </div>
        ) : (
          sections.map(([sectionName, items]) => (
            <div key={sectionName} className="py-1.5">
              <div className="px-3.5 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                {sectionName}
              </div>
              {items.map((item) => {
                const Icon = item.icon || ArrowRight;
                const isActive = item.flatIdx === activeIndex;
                return (
                  <div
                    key={item.key}
                    onMouseEnter={() => setActiveIndex(item.flatIdx)}
                    onClick={() => goToPath(item.path)}
                    className={`mx-1.5 px-2.5 py-2 rounded-xl flex items-center gap-3 cursor-pointer transition-colors ${
                      isActive ? 'bg-teal-50 text-slate-900' : 'hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${
                      isActive ? 'bg-teal-600 text-white' : 'bg-slate-100 text-slate-600'
                    }`}>
                      <Icon className="w-4 h-4" />
                    </div>

                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold truncate text-slate-800">{item.title}</span>
                        {item.badge && (
                          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${item.badgeClass}`}>
                            {item.badge}
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <p className="text-xs text-slate-400 truncate">{item.subtitle}</p>
                      )}
                    </div>

                    {/* Inline quick action pills (e.g. Client -> Invoices / Ledger) */}
                    {item.actions && item.actions.length > 0 && (
                      <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                        {item.actions.map((act) => (
                          <button
                            key={act.label}
                            type="button"
                            onClick={() => goToPath(act.path)}
                            className="px-2 py-1 rounded-md text-[11px] font-semibold bg-white border border-slate-200 text-teal-700 hover:bg-teal-600 hover:text-white hover:border-teal-600 transition-colors cursor-pointer"
                          >
                            {act.label}
                          </button>
                        ))}
                      </div>
                    )}

                    {item.code && (
                      <kbd className="px-2 py-0.5 text-[11px] font-mono font-semibold bg-slate-100 text-slate-600 border border-slate-200 rounded shrink-0">
                        {item.code}
                      </kbd>
                    )}

                    {isActive && !item.code && !item.actions && (
                      <CornerDownLeft className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      <div className="px-3.5 py-1.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-400">
        <span>↑↓ navigate · Enter open · Esc close</span>
        <span>Shortcut: <kbd className="font-mono text-slate-500">Ctrl+K</kbd></span>
      </div>
    </div>
  );

  return (
    <div ref={containerRef} className="relative flex items-center">
      {/* Desktop Header Search Input */}
      <div className="hidden md:block relative w-72 lg:w-[420px]">
        <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          ref={inputRef}
          type="text"
          value={queryText}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQueryText(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Search invoices, clients, or type command (inv, fy, ob)..."
          className="w-full pl-9 pr-16 py-1.5 bg-slate-800/90 hover:bg-slate-800 focus:bg-slate-800 text-sm text-white placeholder-slate-400 rounded-xl border border-slate-700/80 focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/30 transition-all"
        />
        {queryText ? (
          <button
            type="button"
            onClick={() => {
              setQueryText('');
              setResults(null);
              inputRef.current?.focus();
            }}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer bg-transparent border-none p-0.5"
            title="Clear search"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        ) : (
          <kbd className="hidden lg:inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-mono text-slate-400 bg-slate-900/80 border border-slate-700 rounded absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none">
            Ctrl K
          </kbd>
        )}

        {open && (
          <div className="absolute left-0 right-0 top-11 w-[460px] lg:w-[540px] max-w-[90vw]">
            {renderDropdown()}
          </div>
        )}
      </div>

      {/* Mobile Search Trigger */}
      <button
        type="button"
        onClick={() => {
          setMobileOpen(true);
          setOpen(true);
          setTimeout(() => mobileInputRef.current?.focus(), 20);
        }}
        className="md:hidden p-2 rounded-full text-slate-300 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
        title="Global Search (Ctrl+K)"
      >
        <Search className="w-5 h-5" />
      </button>

      {/* Mobile Full-Width Overlay Search */}
      {mobileOpen && (
        <div className="md:hidden fixed inset-x-0 top-0 z-50 bg-slate-900 p-3 border-b border-slate-800 shadow-xl">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                ref={mobileInputRef}
                type="text"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Search invoices, clients, commands..."
                className="w-full pl-9 pr-3 py-2 bg-slate-800 text-sm text-white placeholder-slate-400 rounded-xl border border-slate-700 focus:border-teal-500 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => { setMobileOpen(false); setOpen(false); }}
              className="p-2 text-slate-300 hover:text-white"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div className="mt-2">{renderDropdown()}</div>
        </div>
      )}
    </div>
  );
}
