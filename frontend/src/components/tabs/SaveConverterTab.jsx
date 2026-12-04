import { useState, useRef, useEffect, useMemo } from 'react';
import { useGameData } from '../../contexts/GameDataContext';
import { loc } from '../../utils/localization';
import { detectSaveFormat, inspectSaveData, convertSaveData, applySaveEdits, EMPTY_SAVE_EDITS, hasSaveEdits, sanitizeCountInput, ITEM_MAX_STACK, decimalizeClientDoubles } from '../../utils/saveConverter';
import { inspectSave, convertSave } from '../../api';

// Rows an add-picker renders; the result list scrolls beyond this. Matches are
// ranked so an exact-name entry (e.g. "Dragon") is never crowded out by
// substring hits.
const PICKER_LIMIT = 50;

// Exact name match first, then names starting with the query, then everything else.
const rankMatch = (name, q) => (name === q ? 0 : name.startsWith(q) ? 1 : 2);

// Fallback level cap for companions missing from the game catalog.
const BUDDY_LEVEL_FALLBACK = 99;

export default function SaveConverterTab() {
  const { data: gameData, lang, loadCategory } = useGameData();
  const gamedataCharacters = gameData?.characters || null;
  const gamedataItems = gameData?.items || null;
  const gamedataBuddies = gameData?.buddies || null;

  // Character + item + companion names come from the game database; load the
  // catalogs lazily and cache them in the shared context so the Characters /
  // Items / Buddies tabs reuse them.
  useEffect(() => {
    if (!gamedataCharacters) loadCategory('characters');
  }, [gamedataCharacters, loadCategory]);

  useEffect(() => {
    if (!gamedataItems) loadCategory('items');
  }, [gamedataItems, loadCategory]);

  useEffect(() => {
    if (!gamedataBuddies) loadCategory('buddies');
  }, [gamedataBuddies, loadCategory]);

  const charNameById = useMemo(() => {
    const map = {};
    (gamedataCharacters || []).forEach(c => {
      if (c && c.ID !== undefined) map[c.ID] = loc(c.NameString, lang, `Character #${c.ID}`);
    });
    return map;
  }, [gamedataCharacters, lang]);

  const itemNameById = useMemo(() => {
    const map = {};
    (gamedataItems || []).forEach(it => {
      if (it && it.item_index !== undefined) map[it.item_index] = loc(it.NameString, lang, `Item #${it.item_index}`);
    });
    return map;
  }, [gamedataItems, lang]);

  const buddyNameById = useMemo(() => {
    const map = {};
    (gamedataBuddies || []).forEach(b => {
      if (b && b.ID !== undefined) map[b.ID] = loc(b.NameString, lang, `Companion #${b.ID}`);
    });
    return map;
  }, [gamedataBuddies, lang]);

  const buddyCatalogById = useMemo(() => {
    const map = {};
    (gamedataBuddies || []).forEach(b => {
      if (b && b.ID !== undefined) map[b.ID] = b;
    });
    return map;
  }, [gamedataBuddies]);

  // Per-character job display names from the catalog (up to 3 job variants);
  // an empty array means the catalog entry is unknown and slots stay editable.
  const charJobsById = useMemo(() => {
    const map = {};
    (gamedataCharacters || []).forEach(c => {
      if (c && c.ID !== undefined) {
        map[c.ID] = (c.JobsInfo || []).map(j => (j ? loc(j.NameString, lang, '') : ''));
      }
    });
    return map;
  }, [gamedataCharacters, lang]);

  const [sourceData, setSourceData] = useState(null);
  const [fileName, setFileName] = useState('');
  const [fileSize, setFileSize] = useState('');
  const [inspection, setInspection] = useState(null);
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [targetFormat, setTargetFormat] = useState('retb');
  const [convertedResult, setConvertedResult] = useState(null);
  // True while the debounced conversion is pending (or running): the download
  // button spins and stays disabled so it can never export a stale output.
  const [converting, setConverting] = useState(false);
  const [edits, setEdits] = useState(EMPTY_SAVE_EDITS);
  const [isWindowDragging, setIsWindowDragging] = useState(false);
  const [showJsonViewer, setShowJsonViewer] = useState(false);
  const [toastMessage, setToastMessage] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingText, setLoadingText] = useState('');
  const [error, setError] = useState(null);
  const [itemSearch, setItemSearch] = useState('');
  const [itemAddCount, setItemAddCount] = useState('1');
  const [buddySearch, setBuddySearch] = useState('');
  const [buddyAddLevel, setBuddyAddLevel] = useState('1');
  const [charSearch, setCharSearch] = useState('');
  // Character pending removal confirmation ({id} while the popup is open).
  const [charRemoveTarget, setCharRemoveTarget] = useState(null);
  // Roster sort order: id (save order), alphabetical, or by job level.
  const [charSort, setCharSort] = useState('id');
  // Which edit-family sections are expanded (toggled from the count cards).
  const [openSections, setOpenSections] = useState({ characters: true, buddies: true, items: true });

  const fileInputRef = useRef(null);
  const dragCounter = useRef(0);

  const showToast = (msg) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // Global window drag & drop event handling
  useEffect(() => {
    const handleWindowDragEnter = (e) => {
      e.preventDefault();
      dragCounter.current += 1;
      if (e.dataTransfer?.items?.length > 0) {
        setIsWindowDragging(true);
      }
    };

    const handleWindowDragLeave = (e) => {
      e.preventDefault();
      dragCounter.current -= 1;
      if (dragCounter.current <= 0) {
        dragCounter.current = 0;
        setIsWindowDragging(false);
      }
    };

    const handleWindowDragOver = (e) => {
      e.preventDefault();
    };

    const handleWindowDrop = (e) => {
      e.preventDefault();
      dragCounter.current = 0;
      setIsWindowDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) {
        readFile(file);
      }
    };

    window.addEventListener('dragenter', handleWindowDragEnter);
    window.addEventListener('dragleave', handleWindowDragLeave);
    window.addEventListener('dragover', handleWindowDragOver);
    window.addEventListener('drop', handleWindowDrop);

    return () => {
      window.removeEventListener('dragenter', handleWindowDragEnter);
      window.removeEventListener('dragleave', handleWindowDragLeave);
      window.removeEventListener('dragover', handleWindowDragOver);
      window.removeEventListener('drop', handleWindowDrop);
    };
  }, []);

  const processJsonData = async (jsonObj, name = 'savefile.json', sizeStr = '') => {
    setError(null);
    setConvertedResult(null);
    try {
      setLoading(true);
      setLoadingText('Inspecting savefile structure...');

      const fmt = detectSaveFormat(jsonObj);
      if (fmt === 'unknown') {
        throw new Error('Unrecognized savefile format. Expected Project Liminal Gate or ReTB JSON.');
      }

      let inspectRes;
      try {
        inspectRes = inspectSaveData(jsonObj);
      } catch (e) {
        inspectRes = await inspectSave(jsonObj);
      }

      setSourceData(jsonObj);
      setFileName(name);
      setFileSize(sizeStr);
      setInspection(inspectRes);
      setSelectedAccountId(inspectRes.active_account_id);
      setEdits(EMPTY_SAVE_EDITS);

      // The editor's default target is the save's own format; use "Swap
      // Target" to convert to the other one.
      setTargetFormat(inspectRes.format);

      showToast(`Loaded ${name} (${inspectRes.format_label})`);
    } catch (err) {
      setError(err.message || 'Failed to parse savefile JSON.');
    } finally {
      setLoading(false);
      setLoadingText('');
    }
  };

  const doConvert = async (dataToConvert, targetFmt, accId) => {
    try {
      let res;
      try {
        res = convertSaveData(dataToConvert, targetFmt, accId);
      } catch (e) {
        res = await convertSave(dataToConvert, targetFmt, accId);
      }
      setConvertedResult(res);
    } catch (err) {
      setError(`Conversion error: ${err.message}`);
    }
  };

  // Single conversion trigger: any change to the loaded file, target format,
  // selected account, or inline edits re-runs the conversion (debounced so
  // typing in an edit field doesn't convert every keystroke). The spinner
  // covers both the debounce wait and the conversion itself.
  useEffect(() => {
    if (!sourceData) {
      // Loading another file can cancel an in-flight debounce; don't leave
      // the flag stuck on while the editor is empty.
      setConverting(false);
      return;
    }
    setConverting(true);
    const handle = setTimeout(async () => {
      const dataToConvert = applySaveEdits(sourceData, edits, selectedAccountId);
      await doConvert(dataToConvert, targetFormat, selectedAccountId);
      setConverting(false);
    }, 300);
    return () => clearTimeout(handle);
  }, [sourceData, edits, targetFormat, selectedAccountId]);

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    readFile(file);
  };

  const readFile = (file) => {
    if (!file.name.toLowerCase().endsWith('.json') && file.type && !file.type.includes('json')) {
      setError(`File "${file.name}" is not a JSON file. Please drop a valid .json savefile.`);
      return;
    }

    setLoading(true);
    setLoadingText(`Reading ${file.name}...`);
    setError(null);

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const text = event.target.result;
        const parsed = JSON.parse(text);
        const sizeKb = (file.size / 1024).toFixed(1);
        const sizeStr = file.size > 1024 * 1024 
          ? `${(file.size / (1024 * 1024)).toFixed(2)} MB` 
          : `${sizeKb} KB`;
        processJsonData(parsed, file.name, sizeStr);
      } catch (e) {
        setLoading(false);
        setError(`Failed to parse JSON in "${file.name}": ${e.message}`);
      }
    };
    reader.onerror = () => {
      setLoading(false);
      setError(`Error reading "${file.name}".`);
    };
    reader.readAsText(file);
  };

  const handleTargetFormatChange = (newTarget) => {
    setTargetFormat(newTarget);
  };

  const handleAccountSelect = (accId) => {
    setSelectedAccountId(accId);
    setEdits(EMPTY_SAVE_EDITS);
  };

  const handleResetEdits = () => {
    setEdits(EMPTY_SAVE_EDITS);
    showToast('Edits reverted to the loaded save.');
  };

  const handleEditChange = (field, value) => {
    setEdits(prev => ({
      ...prev,
      [field]: field === 'username' ? value : sanitizeCountInput(value)
    }));
  };

  const handleCharEdit = (charId, field, raw) => {
    setEdits(prev => {
      const characters = { ...prev.characters };
      const entry = { ...(characters[charId] || {}) };
      const value = sanitizeCountInput(raw);
      if (value === null) delete entry[field];
      else entry[field] = value;
      if (Object.keys(entry).length === 0) delete characters[charId];
      else characters[charId] = entry;
      return { ...prev, characters };
    });
  };

  // Job unlock toggle: locking clears a remembered level for that slot, and
  // flipping back to the loaded state clears the edit entirely, keeping the
  // modified indicators accurate.
  const handleCharJobToggle = (charId, jobIndex, loadedUnlocked) => {
    setEdits(prev => {
      const characters = { ...prev.characters };
      const entry = { ...(characters[charId] || {}) };
      const jobs = { ...(entry.jobs || {}) };
      const jobLevels = { ...(entry.jobLevels || {}) };
      const target = jobs[jobIndex] !== undefined ? (jobs[jobIndex] ? 0 : 1) : (loadedUnlocked ? 0 : 1);
      if (target === (loadedUnlocked ? 1 : 0)) {
        delete jobs[jobIndex];
        delete jobLevels[jobIndex];
      } else {
        jobs[jobIndex] = target;
        if (target === 0) delete jobLevels[jobIndex];
      }
      if (Object.keys(jobs).length === 0) delete entry.jobs;
      else entry.jobs = jobs;
      if (Object.keys(jobLevels).length === 0) delete entry.jobLevels;
      if (Object.keys(entry).length === 0) delete characters[charId];
      else characters[charId] = entry;
      return { ...prev, characters };
    });
  };

  // Per-job level edit (1-90); typing the loaded level clears the edit.
  const handleCharJobLevel = (charId, slot, raw, loadedLevel) => {
    setEdits(prev => {
      const characters = { ...prev.characters };
      const entry = { ...(characters[charId] || {}) };
      const jobLevels = { ...(entry.jobLevels || {}) };
      const value = sanitizeCountInput(raw);
      if (!value) delete jobLevels[slot];
      else jobLevels[slot] = Math.min(90, Math.max(1, value));
      if (jobLevels[slot] === loadedLevel) delete jobLevels[slot];
      if (Object.keys(jobLevels).length === 0) delete entry.jobLevels;
      else entry.jobLevels = jobLevels;
      if (Object.keys(entry).length === 0) delete characters[charId];
      else characters[charId] = entry;
      return { ...prev, characters };
    });
  };

  const handleAddChar = (id) => {
    setEdits(prev => {
      // Re-adding a previously removed character clears the removal mark.
      const charRemovals = { ...(prev.charRemovals || {}) };
      delete charRemovals[id];
      return { ...prev, charRemovals, charAdds: [...(prev.charAdds || []), { id }] };
    });
    setCharSearch('');
  };

  // Removal is a two-step edit: the cross icon only arms the confirmation
  // popup; the roster entry is dropped from the converted save after Confirm.
  const openRemoveCharConfirm = (c) => setCharRemoveTarget(c);

  const cancelRemoveChar = () => setCharRemoveTarget(null);

  const confirmRemoveChar = () => {
    const id = charRemoveTarget?.id;
    setCharRemoveTarget(null);
    if (!Number.isFinite(id)) return;
    setEdits(prev => {
      const characters = { ...prev.characters };
      delete characters[id];
      return { ...prev, characters, charRemovals: { ...(prev.charRemovals || {}), [id]: true } };
    });
    showToast(`${getCharName(id)} marked for removal from the account.`);
  };

  const handleRemoveCharAdd = (addIndex) => {
    setEdits(prev => {
      const charAdds = (prev.charAdds || []).filter((_, i) => i !== addIndex);
      // drop any per-char edits left behind by the removed addition
      const removed = (prev.charAdds || [])[addIndex];
      const characters = { ...prev.characters };
      if (removed && Object.prototype.hasOwnProperty.call(characters, removed.id)) {
        delete characters[removed.id];
      }
      return { ...prev, charAdds, characters };
    });
  };

  // Item counts: '' clears the edit (back to the loaded save), an explicit 0
  // removes the item from the pouch.
  const handleItemEdit = (itemId, raw) => {
    setEdits(prev => {
      const items = { ...prev.items };
      const value = sanitizeCountInput(raw);
      if (value === null) delete items[itemId];
      else items[itemId] = Math.min(value, ITEM_MAX_STACK);
      return { ...prev, items };
    });
  };

  const handleAddItem = (itemId) => {
    const count = Math.max(1, Math.min(sanitizeCountInput(itemAddCount) ?? 1, ITEM_MAX_STACK));
    setEdits(prev => ({ ...prev, items: { ...prev.items, [itemId]: count } }));
    setItemSearch('');
  };

  // Companion levels: '' clears the edit (back to the loaded save), an
  // explicit 0 removes the copy from the roster.
  const handleBuddyEdit = (iid, bid, raw) => {
    setEdits(prev => {
      const buddies = { ...prev.buddies };
      const value = sanitizeCountInput(raw);
      if (value === null) delete buddies[iid];
      else buddies[iid] = { lv: Math.min(value, buddyMaxLevel(bid)) };
      return { ...prev, buddies };
    });
  };

  const handleAddBuddy = (bid) => {
    const lv = Math.max(1, Math.min(sanitizeCountInput(buddyAddLevel) ?? 1, buddyMaxLevel(bid)));
    setEdits(prev => ({ ...prev, buddyAdds: [...(prev.buddyAdds || []), { bid, lv }] }));
    setBuddySearch('');
  };

  const handleRemoveBuddyAdd = (addIndex) => {
    setEdits(prev => ({ ...prev, buddyAdds: (prev.buddyAdds || []).filter((_, i) => i !== addIndex) }));
  };

  const toggleSection = (key) => {
    setOpenSections(prev => ({ ...prev, [key]: !prev[key] }));
  };

  const handleDownload = () => {
    if (!convertedResult?.data) return;
    const jsonStr = exportText(convertedResult);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = convertedResult.suggested_filename || 'converted-save.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${convertedResult.suggested_filename}!`);
  };

  const handleCopyJson = () => {
    if (!convertedResult?.data) return;
    const jsonStr = exportText(convertedResult);
    navigator.clipboard.writeText(jsonStr);
    showToast('Converted JSON copied to clipboard!');
  };

  const handleReset = () => {
    setSourceData(null);
    setInspection(null);
    setConvertedResult(null);
    setFileName('');
    setFileSize('');
    setError(null);
    setEdits(EMPTY_SAVE_EDITS);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const getCharName = (id) => charNameById[id] || `Character #${id}`;

  // Job slots are (exp << 12) | level wire values; level 0 = locked.
  const jobLevelOf = (v) => Math.max(0, Math.min(90, Math.floor(Number(v) || 0) & 0xFFF));

  const getItemName = (id) => itemNameById[id] || `Item #${id}`;

  const getBuddyName = (id) => buddyNameById[id] || `Companion #${id}`;

  const buddyMaxLevel = (bid) => buddyCatalogById[bid]?.MaxLevel || BUDDY_LEVEL_FALLBACK;

  const buddyThumbUrl = (bid) => {
    const b = buddyCatalogById[bid];
    return b?.thumb_file ? `/api/assets/image?path=${encodeURIComponent(b.thumb_file)}` : null;
  };

  const itemIconUrl = (id) => `/api/assets/item/item_${String(id).padStart(2, '0')}.png`;

  const editsActive = hasSaveEdits(edits);

  // Serialized export text. JSON.stringify emits integral values without a
  // decimal point, and the Liminal Gate client parses several fields
  // (jobLevels, jobSlots, dates, questClearDate) with LitJson's double
  // accessor, which refuses integers — so liminal-target output is
  // re-decimalised before it reaches the clipboard, the preview, or the
  // downloaded file.
  const exportText = (result) => {
    if (!result?.data) return '';
    const text = JSON.stringify(result.data, null, 2);
    return result.target_format === 'liminal' ? decimalizeClientDoubles(text) : text;
  };

  // Per-family edit counts driving the modified dots on the count cards.
  const charAdds = edits.charAdds || [];
  const charRemovals = edits.charRemovals || {};
  const removedCharCount = Object.keys(charRemovals).length;
  const charEditCount = Object.keys(edits.characters).length + charAdds.length + removedCharCount;
  const buddyEditCount = Object.keys(edits.buddies || {}).length + (edits.buddyAdds?.length || 0);
  const itemEditCount = Object.keys(edits.items || {}).length;
  const statEditDots = {
    username: Boolean(edits.username && edits.username.trim()),
    coins: edits.coins !== null && edits.coins !== undefined,
    freeEnergy: edits.freeEnergy !== null && edits.freeEnergy !== undefined
  };

  const activeAccountSummary = inspection?.accounts?.find(a => a.account_id === selectedAccountId) || inspection?.accounts?.[0];

  // Effective item pouch: the loaded save's held items overlaid with count
  // edits (a zeroed edit removes the item entirely).
  const heldItems = useMemo(() => {
    const map = new Map();
    (activeAccountSummary?.items || []).forEach(it => map.set(it.id, { count: it.count, edited: false }));
    Object.entries(edits.items || {}).forEach(([k, v]) => {
      const id = Number(k);
      if (!Number.isFinite(id) || v === null || v === undefined) return;
      map.set(id, { count: v, edited: true });
    });
    return [...map.entries()]
      .filter(([, it]) => it.count > 0)
      .sort((a, b) => a[0] - b[0])
      .map(([id, it]) => ({ id, count: it.count, edited: it.edited }));
  }, [activeAccountSummary, edits.items]);

  const heldItemIds = useMemo(() => new Set(heldItems.map(it => it.id)), [heldItems]);

  // Add-item picker: search the game catalog by name or id, held items excluded.
  const itemMatches = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    if (!q || !gamedataItems) return [];
    const matches = [];
    for (const it of gamedataItems) {
      const id = it?.item_index;
      if (id === undefined || heldItemIds.has(id)) continue;
      const name = (itemNameById[id] || '').toLowerCase();
      if (name.includes(q) || String(id) === q) {
        matches.push({ id, rank: rankMatch(name, q) });
      }
    }
    matches.sort((a, b) => a.rank - b.rank || a.id - b.id);
    return matches.slice(0, PICKER_LIMIT).map(m => m.id);
  }, [gamedataItems, itemSearch, heldItemIds, itemNameById]);

  // Effective character roster: loaded characters (minus removals) plus the
  // add-picker recruits, ordered by the roster sort (id / name / level).
  const effectiveChars = useMemo(() => {
    const loaded = (activeAccountSummary?.top_characters || [])
      .filter(c => !charRemovals[c.id])
      .map(c => ({ ...c, added: false }));
    const adds = charAdds.map((a, idx) => ({
      id: a.id,
      added: true,
      addIndex: idx,
      job_id: 0,
      sb: 0,
      luck: 0,
      job_levels: [1, 0, 0]
    }));
    const chars = [...loaded, ...adds];
    const nameOf = (c) => (charNameById[c.id] || `#${c.id}`).toLowerCase();
    const levelOf = (c) => Math.max(0, ...(c.job_levels || []).map(jobLevelOf));
    if (charSort === 'name') {
      chars.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.id - b.id);
    } else if (charSort === 'level') {
      chars.sort((a, b) => levelOf(b) - levelOf(a) || a.id - b.id);
    } else {
      chars.sort((a, b) => a.id - b.id);
    }
    return chars;
  }, [activeAccountSummary, charAdds, charRemovals, charSort, charNameById]);

  const ownedCharIds = useMemo(() => (
    new Set(effectiveChars.map(c => c.id))
  ), [effectiveChars]);

  // Add-character picker: search the catalog by name or ID. Characters already
  // in the save still match (flagged `owned`) so the picker can show them
  // greyed out instead of silently hiding them.
  const charMatches = useMemo(() => {
    const q = charSearch.trim().toLowerCase();
    if (!q || !gamedataCharacters) return [];
    const matches = [];
    for (const c of gamedataCharacters) {
      const id = c?.ID;
      if (id === undefined) continue;
      const name = (charNameById[id] || '').toLowerCase();
      if (name.includes(q) || String(id) === q) {
        matches.push({ id, owned: ownedCharIds.has(id), rank: rankMatch(name, q) });
      }
    }
    matches.sort((a, b) => a.rank - b.rank || a.id - b.id);
    return matches.slice(0, PICKER_LIMIT);
  }, [gamedataCharacters, charSearch, ownedCharIds, charNameById]);

  // Effective companion roster: the loaded copies overlaid with level edits
  // (a zeroed edit removes the copy) plus the freshly added copies.
  const heldBuddies = useMemo(() => {    const out = [];
    (activeAccountSummary?.buddies || []).forEach(b => {
      const e = (edits.buddies || {})[b.iid];
      if (e) {
        if (!e.lv) return;
        out.push({ ...b, lv: e.lv, edited: true });
      } else {
        out.push({ ...b, edited: false });
      }
    });
    (edits.buddyAdds || []).forEach((a, idx) => {
      out.push({ iid: 0, bid: a.bid, lv: a.lv, edited: true, added: true, addIndex: idx });
    });
    return out;
  }, [activeAccountSummary, edits.buddies, edits.buddyAdds]);

  const heldBuddySpeciesCounts = useMemo(() => {
    const counts = {};
    heldBuddies.forEach(b => { counts[b.bid] = (counts[b.bid] || 0) + 1; });
    return counts;
  }, [heldBuddies]);

  // Add-companion picker: search the game catalog by name or id. Unlike items,
  // held species stay searchable — multiple copies of a companion are legal.
  const buddyMatches = useMemo(() => {
    const q = buddySearch.trim().toLowerCase();
    if (!q || !gamedataBuddies) return [];
    const matches = [];
    for (const b of gamedataBuddies) {
      const id = b?.ID;
      if (id === undefined) continue;
      const name = (buddyNameById[id] || '').toLowerCase();
      if (name.includes(q) || String(id) === q) {
        matches.push({ id, rank: rankMatch(name, q) });
      }
    }
    matches.sort((a, b) => a.rank - b.rank || a.id - b.id);
    return matches.slice(0, PICKER_LIMIT).map(m => m.id);
  }, [gamedataBuddies, buddySearch, buddyNameById]);

  return (
    <div className="save-converter-container">
      {/* Fullscreen drag overlay when file is dragged anywhere over the window */}
      {isWindowDragging && (
        <div className="drag-fullscreen-overlay">
          <div className="dropzone-icon" style={{ width: '90px', height: '90px', fontSize: '36px' }}>
            <i className="fa-solid fa-file-import"></i>
          </div>
          <h2>Drop Savefile to Edit</h2>
          <p>Supports Project Liminal Gate and ReTB save formats</p>
        </div>
      )}

      {/* Toast Notification */}
      {toastMessage && (
        <div className="toast-notice">
          <i className="fa-solid fa-circle-check" style={{ color: '#4ade80' }}></i>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Hero Header */}
      <div className="save-converter-hero">
        <div className="save-hero-text">
          <h2>
            <i className="fa-solid fa-arrow-right-arrow-left" style={{ color: 'var(--accent-blue)' }}></i>
            Savefile Editor
          </h2>
          <p>
            Drop or select a savegame file to edit characters, companions, items and more — it exports back in its own format, or converts between <strong>Project Liminal Gate</strong> (<code>bootstrap-state.json</code>) and <strong>ReTB</strong> (<code>tb-save.json</code>).
          </p>
        </div>
      </div>

      {loading && (
        <div style={{ background: 'rgba(56, 189, 248, 0.1)', border: '1px solid rgba(56, 189, 248, 0.3)', borderRadius: '16px', padding: '16px 20px', color: 'var(--accent-blue)', display: 'flex', alignItems: 'center', gap: '12px' }}>
          <i className="fa-solid fa-spinner fa-spin" style={{ fontSize: '1.2rem' }}></i>
          <span>{loadingText || 'Processing save file...'}</span>
        </div>
      )}

      {error && (
        <div className="error-banner" style={{ background: 'rgba(239, 68, 68, 0.15)', border: '1px solid rgba(239, 68, 68, 0.4)', borderRadius: '16px', padding: '16px 20px', color: '#f87171', display: 'flex', alignItems: 'center', gap: '12px' }}>
          <i className="fa-solid fa-triangle-exclamation" style={{ fontSize: '1.2rem' }}></i>
          <span>{error}</span>
        </div>
      )}

      {/* Upload Dropzone */}
      <div
        className="save-dropzone"
        onClick={() => fileInputRef.current?.click()}
        style={{ display: sourceData ? 'none' : 'flex' }}
      >
        <input
          type="file"
          ref={fileInputRef}
          onChange={handleFileChange}
          accept=".json,application/json"
          style={{ display: 'none' }}
        />
        <div className="dropzone-icon">
          <i className="fa-solid fa-cloud-arrow-up"></i>
        </div>
        <h3>Drag and drop your savefile here</h3>
        <p>Supports Project Liminal Gate (<code>bootstrap-state*.json</code>) and ReTB (<code>tb-save*.json</code>)</p>
        <button type="button" className="browse-btn" onClick={(e) => { e.stopPropagation(); fileInputRef.current?.click(); }}>
          <i className="fa-solid fa-folder-open" style={{ marginRight: '8px' }}></i>
          Browse File
        </button>
      </div>

      {/* Loaded File Overview Banner */}
      {sourceData && inspection && (
        <>
          <div className="save-overview-banner">
            <div className="file-info-badge">
              <i className="fa-solid fa-file-code file-icon"></i>
              <div className="file-details">
                <h3>{fileName || 'Savefile.json'}</h3>
                <div className="file-meta-tags">
                  <span className={`meta-tag ${inspection.format}`}>
                    {inspection.format === 'liminal' ? 'Project Liminal Gate' : 'ReTB Save'}
                  </span>
                  {fileSize && <span className="meta-tag size">{fileSize}</span>}
                  <span className="meta-tag size">{inspection.account_count} {inspection.account_count === 1 ? 'Account' : 'Accounts'}</span>
                  {editsActive && <span className="meta-tag modified">Modified</span>}
                </div>
              </div>
            </div>

            <div className="file-actions">
              {editsActive && (
                <button className="secondary-btn reset-edits-btn" onClick={handleResetEdits} title="Revert all inline edits">
                  <i className="fa-solid fa-eraser"></i>
                  Reset Changes
                </button>
              )}
              <button className="secondary-btn" onClick={handleReset} title="Load another save file">
                <i className="fa-solid fa-arrow-rotate-left"></i>
                Load Another
              </button>
            </div>
          </div>

          {/* Multi-Account Selector if Liminal Gate save has multiple accounts */}
          {inspection.accounts && inspection.accounts.length > 1 && (
            <div className="account-selector-box">
              <h4>
                <i className="fa-solid fa-users"></i>
                Select Account to Convert ({inspection.accounts.length} found)
              </h4>
              <div className="account-cards-grid">
                {inspection.accounts.map(acc => (
                  <button
                    key={acc.account_id}
                    type="button"
                    className={`account-card ${selectedAccountId === acc.account_id ? 'active' : ''}`}
                    onClick={() => handleAccountSelect(acc.account_id)}
                  >
                    <div className="acc-card-head">
                      <span className="acc-card-name">{acc.username}</span>
                      {selectedAccountId === acc.account_id && (
                        <i className="fa-solid fa-circle-check" style={{ color: 'var(--accent-blue)' }}></i>
                      )}
                    </div>
                    <div className="acc-card-id">{acc.account_id.slice(0, 12)}...</div>
                    <div className="acc-card-stats">
                      <span><i className="fa-solid fa-user"></i> {acc.character_count} chars</span>
                      <span><i className="fa-solid fa-coins" style={{ color: 'var(--accent-amber)' }}></i> {acc.coins.toLocaleString()}</span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Account Summary Stats (name / coins / energy are inline-editable;
              the Characters / Companions / Items cards toggle their editors) */}
          {activeAccountSummary && (
            <div className="stats-summary-row">
              <div className={`mini-stat-card${statEditDots.username ? ' edited' : ''}`}>
                {statEditDots.username && <span className="edit-dot" title="Name modified"></span>}
                <div className="mini-stat-icon" style={{ background: 'rgba(56, 189, 248, 0.1)', color: '#38bdf8' }}>
                  <i className="fa-solid fa-user"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Player Name</h5>
                  <input
                    className="stat-input"
                    type="text"
                    value={edits.username}
                    placeholder={activeAccountSummary.username || 'Player'}
                    onChange={(e) => handleEditChange('username', e.target.value)}
                    title="Edit player name"
                    maxLength={32}
                  />
                </div>
              </div>

              <button
                type="button"
                className={`mini-stat-card mini-stat-toggle${openSections.characters ? ' open' : ''}`}
                onClick={() => toggleSection('characters')}
                title={openSections.characters ? 'Hide the character editor' : 'Show the character editor'}
              >
                {charEditCount > 0 && (
                  <span className="edit-dot" title={`${charEditCount} modified character${charEditCount > 1 ? 's' : ''}`}>
                    {charEditCount}
                  </span>
                )}
                <div className="mini-stat-icon" style={{ background: 'rgba(99, 102, 241, 0.1)', color: '#818cf8' }}>
                  <i className="fa-solid fa-users"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Characters</h5>
                  <p>{effectiveChars.length}</p>
                </div>
                <i className={`fa-solid fa-chevron-${openSections.characters ? 'up' : 'down'} toggle-chev`}></i>
              </button>

              <button
                type="button"
                className={`mini-stat-card mini-stat-toggle${openSections.buddies ? ' open' : ''}`}
                onClick={() => toggleSection('buddies')}
                title={openSections.buddies ? 'Hide the companion editor' : 'Show the companion editor'}
              >
                {buddyEditCount > 0 && (
                  <span className="edit-dot" title={`${buddyEditCount} modified companion${buddyEditCount > 1 ? 's' : ''}`}>
                    {buddyEditCount}
                  </span>
                )}
                <div className="mini-stat-icon" style={{ background: 'rgba(236, 72, 153, 0.1)', color: '#f472b6' }}>
                  <i className="fa-solid fa-paw"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Companions</h5>
                  <p>{heldBuddies.length}</p>
                </div>
                <i className={`fa-solid fa-chevron-${openSections.buddies ? 'up' : 'down'} toggle-chev`}></i>
              </button>

              <button
                type="button"
                className={`mini-stat-card mini-stat-toggle${openSections.items ? ' open' : ''}`}
                onClick={() => toggleSection('items')}
                title={openSections.items ? 'Hide the item editor' : 'Show the item editor'}
              >
                {itemEditCount > 0 && (
                  <span className="edit-dot" title={`${itemEditCount} modified item${itemEditCount > 1 ? 's' : ''}`}>
                    {itemEditCount}
                  </span>
                )}
                <div className="mini-stat-icon" style={{ background: 'rgba(74, 222, 128, 0.1)', color: '#4ade80' }}>
                  <i className="fa-solid fa-flask"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Items Held</h5>
                  <p>{heldItems.length}</p>
                </div>
                <i className={`fa-solid fa-chevron-${openSections.items ? 'up' : 'down'} toggle-chev`}></i>
              </button>

              <div className={`mini-stat-card${statEditDots.coins ? ' edited' : ''}`}>
                {statEditDots.coins && <span className="edit-dot" title="Coins modified"></span>}
                <div className="mini-stat-icon" style={{ background: 'rgba(245, 158, 11, 0.1)', color: '#fbbf24' }}>
                  <i className="fa-solid fa-coins"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Coins</h5>
                  <input
                    className="stat-input stat-input-num"
                    type="number"
                    min="0"
                    value={edits.coins ?? ''}
                    placeholder={activeAccountSummary.coins.toLocaleString()}
                    onChange={(e) => handleEditChange('coins', e.target.value)}
                    title="Edit coins"
                  />
                </div>
              </div>

              <div className={`mini-stat-card${statEditDots.freeEnergy ? ' edited' : ''}`}>
                {statEditDots.freeEnergy && <span className="edit-dot" title="Energy modified"></span>}
                <div className="mini-stat-icon" style={{ background: 'rgba(34, 197, 94, 0.1)', color: '#4ade80' }}>
                  <i className="fa-solid fa-bolt"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Energy (Free)</h5>
                  <input
                    className="stat-input stat-input-num"
                    type="number"
                    min="0"
                    value={edits.freeEnergy ?? ''}
                    placeholder={String(activeAccountSummary.energy_free)}
                    onChange={(e) => handleEditChange('freeEnergy', e.target.value)}
                    title="Edit free energy"
                  />
                </div>
              </div>

              <div className="mini-stat-card">
                <div className="mini-stat-icon" style={{ background: 'rgba(168, 85, 247, 0.1)', color: '#c084fc' }}>
                  <i className="fa-solid fa-map-location-dot"></i>
                </div>
                <div className="mini-stat-content">
                  <h5>Cleared Quests</h5>
                  <p>{activeAccountSummary.quest_clears}</p>
                </div>
              </div>
            </div>
          )}

          {/* Conversion Control Bar */}
          <div className="conversion-control-bar">
            <div className="conversion-path">
              <span className="format-pill source">
                {inspection.format === 'liminal' ? 'Liminal Gate' : 'ReTB'}
              </span>
              <i className="fa-solid fa-arrow-right swap-direction-icon"></i>
              <span className="format-pill target">
                {targetFormat === 'retb' ? 'ReTB Save (tb-save.json)' : 'Liminal Gate (bootstrap-state.json)'}
              </span>
            </div>

            <div className="conversion-actions">
              <button 
                type="button" 
                className="action-btn"
                onClick={() => handleTargetFormatChange(targetFormat === 'retb' ? 'liminal' : 'retb')}
                title="Toggle target format"
              >
                <i className="fa-solid fa-right-left"></i>
                Swap Target
              </button>

              <button 
                type="button" 
                className="action-btn"
                onClick={() => setShowJsonViewer(prev => !prev)}
                title="View JSON content"
              >
                <i className="fa-solid fa-code"></i>
                {showJsonViewer ? 'Hide JSON' : 'Inspect JSON'}
              </button>

              <button 
                type="button" 
                className="action-btn"
                onClick={handleCopyJson}
                disabled={!convertedResult}
              >
                <i className="fa-regular fa-copy"></i>
                Copy JSON
              </button>

              <button
                type="button"
                className="download-btn"
                onClick={handleDownload}
                disabled={!convertedResult || converting}
                title={converting ? 'Converting your edits…' : 'Download the converted save file'}
              >
                <i className={`fa-solid ${converting ? 'fa-spinner fa-spin' : 'fa-download'}`}></i>
                Download Converted Save
              </button>
            </div>
          </div>

          {/* Character Roster Preview (full roster, scrollable, collapsible) */}
          {openSections.characters && activeAccountSummary && (
            <div className="roster-preview-card">
              <div className="roster-header">
                <h4>
                  <i className="fa-solid fa-id-card"></i>
                  Character Roster ({effectiveChars.length}{' '}
                  {effectiveChars.length === 1 ? 'Character' : 'Characters'})
                  {removedCharCount > 0 && (
                    <span
                      className="roster-removed-tag"
                      title={`${removedCharCount} character${removedCharCount > 1 ? 's' : ''} marked for removal — Reset Changes undoes it`}
                    >
                      {removedCharCount} removed
                    </span>
                  )}
                </h4>
                <span className="roster-scroll-hint" title="Edit stats and jobs, or search to add characters">
                  <i className="fa-solid fa-pen"></i>
                  Edit stats, or search to add characters
                </span>
              </div>

              <div className="item-picker">
                <div className="item-picker-controls">
                  <div className="item-picker-search">
                    <i className="fa-solid fa-magnifying-glass"></i>
                    <input
                      type="text"
                      value={charSearch}
                      placeholder="Search a character to add (name or ID)..."
                      onChange={(e) => setCharSearch(e.target.value)}
                    />
                  </div>
                  <label className="item-picker-count roster-sort">
                    <span>Sort</span>
                    <select value={charSort} onChange={(e) => setCharSort(e.target.value)}>
                      <option value="id">ID</option>
                      <option value="name">Name</option>
                      <option value="level">Level</option>
                    </select>
                  </label>
                </div>

                {charSearch.trim() !== '' && (
                  charMatches.length > 0 ? (
                    <div className="item-picker-results">
                      {charMatches.map(({ id, owned }) => (
                        <div key={id} className={`item-picker-result${owned ? ' owned' : ''}`}>
                          <span className="item-picker-name">{getCharName(id)}</span>
                          <span className="item-picker-id">ID {id}</span>
                          {owned ? (
                            <span className="char-owned-tag" title="This character is already in the save file">
                              <i className="fa-solid fa-check"></i>
                              In save
                            </span>
                          ) : (
                            <button type="button" className="item-add-btn" onClick={() => handleAddChar(id)}>
                              <i className="fa-solid fa-plus"></i>
                              Add
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="item-picker-empty">No matching character.</p>
                  )
                )}
              </div>

              {effectiveChars.length === 0 ? (
                <p className="item-empty-note">
                  No characters in this save — search above to add one.
                </p>
              ) : (
                <div className="roster-grid roster-grid-chars">
                  {effectiveChars.map((c, i) => {
                    const charEdit = edits.characters[c.id];
                    const isEdited = Boolean(charEdit) || c.added;
                    const jobNames = charJobsById[c.id] || [];
                    const loadedUnlocked = (slot) => jobLevelOf(c.job_levels?.[slot]) > 0;
                    const effUnlocked = (slot) => (charEdit?.jobs?.[slot] !== undefined
                      ? Boolean(charEdit.jobs[slot])
                      : loadedUnlocked(slot));
                    const effLevel = (slot) => (charEdit?.jobLevels?.[slot] !== undefined
                      ? charEdit.jobLevels[slot]
                      : jobLevelOf(c.job_levels?.[slot]));
                    const effJobId = charEdit?.jobs?.[c.job_id] === 0 ? 0 : (c.job_id || 0);
                    return (
                      <div key={c.added ? `add-${c.addIndex}` : `${c.id}-${i}`} className={`char-badge-card${isEdited ? ' edited' : ''}`}>
                        <div className="char-icon-circle">
                          {c.id}
                        </div>
                        <div className="char-badge-info">
                          <div className="char-name-row">
                            <h5>{getCharName(c.id)}</h5>
                            {c.added && <span className="char-job-tag new-tag">New</span>}
                            <span className="char-job-tag">Job {effJobId + 1}</span>
                            {!c.added && (
                              <button
                                type="button"
                                className="char-remove-btn"
                                onClick={() => openRemoveCharConfirm(c)}
                                title="Remove this character from the account"
                              >
                                <i className="fa-solid fa-xmark"></i>
                              </button>
                            )}
                          </div>
                          <div className="char-edit-row">
                            <label className="char-edit-field">
                              <span>SB%</span>
                              <input
                                type="number"
                                min="0"
                                max="1000"
                                step="0.1"
                                value={((charEdit?.sb ?? c.sb) || 0) / 10}
                                onChange={(e) => {
                                  const pct = parseFloat(e.target.value);
                                  const raw = Number.isFinite(pct)
                                    ? String(Math.round(Math.max(0, Math.min(1000, pct)) * 10))
                                    : '';
                                  handleCharEdit(c.id, 'sb', raw);
                                }}
                                title="Skill Boost % (0–1000, stored ×10 in the save)"
                              />
                            </label>
                            <label className="char-edit-field">
                              <span>LCK%</span>
                              <input
                                type="number"
                                min="0"
                                max="1000"
                                step="0.1"
                                value={((charEdit?.luck ?? c.luck) || 0) / 10}
                                onChange={(e) => {
                                  const pct = parseFloat(e.target.value);
                                  const raw = Number.isFinite(pct)
                                    ? String(Math.round(Math.max(0, Math.min(1000, pct)) * 10))
                                    : '';
                                  handleCharEdit(c.id, 'luck', raw);
                                }}
                                title="Luck % (0–1000, stored ×10 in the save)"
                              />
                            </label>
                          </div>
                          <div className="job-level-rows">
                            {[0, 1, 2].map(slot => {
                              const unlocked = effUnlocked(slot);
                              const jobName = jobNames[slot] || '';
                              const absent = jobNames.length > 0 && !jobName;
                              const equipped = effJobId === slot;
                              const toggleable = slot > 0 && !absent;
                              const title = absent
                                ? 'This character has no additional job in the game data'
                                : slot === 0
                                  ? `${jobName ? `${jobName} — ` : ''}Job 1 is always unlocked${equipped ? ' — equipped' : ''}`
                                  : `${jobName ? `${jobName} — ` : ''}${unlocked ? 'Unlocked' : 'Locked'}${equipped ? ' — equipped' : ''} — click the job chip to ${unlocked ? 'lock' : 'unlock'}`;
                              return (
                                <div
                                  key={slot}
                                  className={`job-level-row${absent ? ' absent' : ''}${equipped ? ' equipped' : ''}`}
                                  title={title}
                                >
                                  <button
                                    type="button"
                                    className={`job-chip${unlocked ? ' unlocked' : ''}${absent ? ' absent' : ''}`}
                                    disabled={!toggleable}
                                    onClick={() => handleCharJobToggle(c.id, slot, loadedUnlocked(slot))}
                                  >
                                    <i className={`fa-solid ${unlocked ? 'fa-circle-check' : 'fa-lock'}`}></i>
                                    J{slot + 1}
                                  </button>
                                  <label className="char-edit-field">
                                    <span>Lv</span>
                                    <input
                                      type="number"
                                      min="0"
                                      max="90"
                                      value={unlocked ? effLevel(slot) : ''}
                                      placeholder="—"
                                      disabled={!unlocked || absent}
                                      onChange={(e) => handleCharJobLevel(c.id, slot, e.target.value, jobLevelOf(c.job_levels?.[slot]))}
                                      title={unlocked ? 'Job level (1–90)' : 'Locked — unlock the job to set its level'}
                                    />
                                  </label>
                                </div>
                              );
                            })}
                            {c.added && (
                              <div className="job-level-row">
                                <button
                                  type="button"
                                  className="buddy-remove-btn"
                                  onClick={() => handleRemoveCharAdd(c.addIndex)}
                                  title="Remove this newly added character"
                                >
                                  <i className="fa-solid fa-xmark"></i>
                                  Remove
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Companion Editor (levels editable per copy, any game companion addable) */}
          {openSections.buddies && (
            <div className="roster-preview-card">
              <div className="roster-header">
                <h4>
                  <i className="fa-solid fa-paw"></i>
                  Companions ({heldBuddies.length} {heldBuddies.length === 1 ? 'Copy' : 'Copies'} Held)
                </h4>
                <span
                  className="roster-scroll-hint"
                  title={`Levels are capped at the species' max level; level 0 removes the copy; clearing the field reverts`}
                >
                  <i className="fa-solid fa-pen"></i>
                  Edit levels, or search to add companions
                </span>
              </div>

              <div className="item-picker">
                <div className="item-picker-controls">
                  <div className="item-picker-search">
                    <i className="fa-solid fa-magnifying-glass"></i>
                    <input
                      type="text"
                      value={buddySearch}
                      placeholder="Search a companion to add (name or ID)..."
                      onChange={(e) => setBuddySearch(e.target.value)}
                    />
                  </div>
                  <label className="item-picker-count">
                    <span>Lv</span>
                    <input
                      type="number"
                      min="1"
                      value={buddyAddLevel}
                      onChange={(e) => setBuddyAddLevel(e.target.value)}
                      title="Level given to newly added companions"
                    />
                  </label>
                </div>

                {buddySearch.trim() !== '' && (
                  buddyMatches.length > 0 ? (
                    <div className="item-picker-results">
                      {buddyMatches.map(id => {
                        const thumb = buddyThumbUrl(id);
                        return (
                          <div key={id} className="item-picker-result">
                            {thumb ? (
                              <img src={thumb} alt="" onError={(e) => { e.target.style.visibility = 'hidden'; }} />
                            ) : (
                              <div className="buddy-thumb-fallback picker">
                                <i className="fa-solid fa-paw"></i>
                              </div>
                            )}
                            <span className="item-picker-name">{getBuddyName(id)}</span>
                            {heldBuddySpeciesCounts[id] && (
                              <span className="buddy-held-tag">held ×{heldBuddySpeciesCounts[id]}</span>
                            )}
                            <span className="item-picker-id">ID {id}</span>
                            <button type="button" className="item-add-btn" onClick={() => handleAddBuddy(id)}>
                              <i className="fa-solid fa-plus"></i>
                              Add
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="item-picker-empty">No matching companion in the game catalog.</p>
                  )
                )}
              </div>

              {heldBuddies.length === 0 ? (
                <p className="item-empty-note">
                  No companions held — search above to add one.
                </p>
              ) : (
                <div className="roster-grid">
                  {heldBuddies.map(b => {
                    const thumb = buddyThumbUrl(b.bid);
                    return (
                      <div key={b.added ? `add-${b.addIndex}` : b.iid} className={`char-badge-card${b.edited ? ' edited' : ''}`}>
                        {thumb ? (
                          <img
                            className="buddy-thumb"
                            src={thumb}
                            alt=""
                            loading="lazy"
                            onError={(e) => { e.target.style.display = 'none'; e.target.nextElementSibling.style.display = 'flex'; }}
                          />
                        ) : null}
                        <div
                          className="buddy-thumb-fallback"
                          style={{ display: thumb ? 'none' : 'flex' }}
                        >
                          <i className="fa-solid fa-paw"></i>
                        </div>
                        <div className="char-badge-info">
                          <h5>{getBuddyName(b.bid)}</h5>
                          <div className="char-edit-row">
                            <span className="char-job-tag">Buddy {b.bid}</span>
                            {b.added ? (
                              <>
                                <span className="char-job-tag">Lv {b.lv}</span>
                                <button
                                  type="button"
                                  className="buddy-remove-btn"
                                  onClick={() => handleRemoveBuddyAdd(b.addIndex)}
                                  title="Drop this newly added copy"
                                >
                                  <i className="fa-solid fa-xmark"></i>
                                  Remove
                                </button>
                              </>
                            ) : (
                              <>
                                {b.iid > 0 && <span className="char-job-tag">#{b.iid}</span>}
                                <label className="char-edit-field">
                                  <span>Lv</span>
                                  <input
                                    type="number"
                                    min="0"
                                    max={buddyMaxLevel(b.bid)}
                                    disabled={!b.iid}
                                    value={(edits.buddies[b.iid]?.lv) ?? b.lv}
                                    onChange={(e) => handleBuddyEdit(b.iid, b.bid, e.target.value)}
                                    title={b.iid > 0
                                      ? `Level 0–${buddyMaxLevel(b.bid)}; 0 removes the copy, clearing the field reverts`
                                      : 'This copy has no inventory id in the save and cannot be edited'}
                                  />
                                </label>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Item Inventory (counts editable, any game item addable, collapsible) */}
          {openSections.items && (
          <div className="roster-preview-card">
            <div className="roster-header">
              <h4>
                <i className="fa-solid fa-flask"></i>
                Item Inventory ({heldItems.length} {heldItems.length === 1 ? 'Item' : 'Items'} Held)
              </h4>
              <span className="roster-scroll-hint" title={`Stacks are capped at ${ITEM_MAX_STACK}; clearing a count reverts to the loaded save`}>
                <i className="fa-solid fa-pen"></i>
                Edit counts, or search to add items
              </span>
            </div>

            <div className="item-picker">
              <div className="item-picker-controls">
                <div className="item-picker-search">
                  <i className="fa-solid fa-magnifying-glass"></i>
                  <input
                    type="text"
                    value={itemSearch}
                    placeholder="Search an item to add (name or ID)..."
                    onChange={(e) => setItemSearch(e.target.value)}
                  />
                </div>
                <label className="item-picker-count">
                  <span>Qty</span>
                  <input
                    type="number"
                    min="1"
                    max={ITEM_MAX_STACK}
                    value={itemAddCount}
                    onChange={(e) => setItemAddCount(e.target.value)}
                    title="Count given to newly added items"
                  />
                </label>
              </div>

              {itemSearch.trim() !== '' && (
                itemMatches.length > 0 ? (
                  <div className="item-picker-results">
                    {itemMatches.map(id => (
                      <div key={id} className="item-picker-result">
                        <img src={itemIconUrl(id)} alt="" onError={(e) => { e.target.style.visibility = 'hidden'; }} />
                        <span className="item-picker-name">{getItemName(id)}</span>
                        <span className="item-picker-id">ID {id}</span>
                        <button type="button" className="item-add-btn" onClick={() => handleAddItem(id)}>
                          <i className="fa-solid fa-plus"></i>
                          Add
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="item-picker-empty">No matching item in the game catalog (already held items are listed below).</p>
                )
              )}
            </div>

            {heldItems.length === 0 ? (
              <p className="item-empty-note">
                The pouch is empty — search above to add an item.
              </p>
            ) : (
              <div className="roster-grid">
                {heldItems.map(({ id, count, edited }) => (
                  <div key={id} className={`char-badge-card${edited ? ' edited' : ''}`}>
                    <img
                      className="item-thumb"
                      src={itemIconUrl(id)}
                      alt=""
                      loading="lazy"
                      onError={(e) => { e.target.style.display = 'none'; e.target.nextElementSibling.style.display = 'flex'; }}
                    />
                    <div className="item-thumb-fallback">
                      <i className="fa-solid fa-gem"></i>
                    </div>
                    <div className="char-badge-info">
                      <h5>{getItemName(id)}</h5>
                      <div className="char-edit-row">
                        <span className="char-job-tag">Item {id}</span>
                        <label className="char-edit-field">
                          <span>Qty</span>
                          <input
                            type="number"
                            min="0"
                            max={ITEM_MAX_STACK}
                            value={edits.items[id] ?? count}
                            onChange={(e) => handleItemEdit(id, e.target.value)}
                            title={`Count 0–${ITEM_MAX_STACK}; 0 removes the item, clearing the field reverts`}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          )}

          {/* Remove-character confirmation popup */}
          {charRemoveTarget && (
            <div className="modal-backdrop" onClick={cancelRemoveChar}>
              <div className="remove-confirm-card" onClick={(e) => e.stopPropagation()}>
                <div className="remove-confirm-icon">
                  <i className="fa-solid fa-user-slash"></i>
                </div>
                <h4>Remove {getCharName(charRemoveTarget.id)}?</h4>
                <p>
                  This character leaves the account's roster in the exported save.
                  Your original file on disk stays untouched, and Reset Changes
                  undoes the removal.
                </p>
                <div className="remove-confirm-actions">
                  <button type="button" className="secondary-btn" onClick={cancelRemoveChar}>
                    <i className="fa-solid fa-xmark"></i>
                    Cancel
                  </button>
                  <button type="button" className="remove-confirm-btn" onClick={confirmRemoveChar}>
                    <i className="fa-solid fa-trash-can"></i>
                    Remove
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* JSON Viewer */}
          {showJsonViewer && convertedResult?.data && (
            <div className="json-viewer-card">
              <div className="json-viewer-head">
                <h4>
                  <i className="fa-solid fa-file-lines"></i>
                  Converted Output Preview ({convertedResult.suggested_filename})
                </h4>
                <button className="secondary-btn" onClick={handleCopyJson}>
                  <i className="fa-regular fa-copy"></i> Copy
                </button>
              </div>
              <pre className="json-pre-block">
                {exportText(convertedResult)}
              </pre>
            </div>
          )}
        </>
      )}
    </div>
  );
}
