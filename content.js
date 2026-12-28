(() => {
  'use strict';

  if (window.top !== window.self || window.__FAB_LIBRARY_MANAGER__) return;
  window.__FAB_LIBRARY_MANAGER__ = true;

  const APP_VERSION = '0.9.1';
  const API = '/p/agents/listings/search';
  const PAGE_SIZE = 24;
  const MIN_SEARCH_INTERVAL_MS = 8000;
  // Keep the same key as v0.1 so the user's existing queue and cursor are preserved.
  const STORAGE_PREFIX = 'fab_library_manager_official_v1:';
  const ACTIVE_POINTER_KEY = STORAGE_PREFIX + '__active_product__';
  const PANEL_POSITION_KEY = STORAGE_PREFIX + '__panel_position__';
  const CONTINUOUS_MODE_KEY = STORAGE_PREFIX + '__continuous_mode__';
  const AUTO_ACQUIRE_KEY = STORAGE_PREFIX + '__auto_acquire__';
  const AUTO_RUN_KEY = STORAGE_PREFIX + '__auto_run__';
  const AUTO_STOP_REQUESTED_KEY = STORAGE_PREFIX + '__auto_stop_requested__';
  // Fab's own account-library search endpoint. This is a read-only, undocumented
  // website endpoint (not part of the public Fab Agent API) and may change.
  const LIBRARY_STORAGE_KEY = STORAGE_PREFIX + '__real_library_inventory__';
  const LIBRARY_START_URL = '/i/library/search?sort_by=-createdAt&source=acquired';
  const LIBRARY_REQUEST_INTERVAL_MS = 900;
  const AUTO_ADVANCE_DELAY_MS = 2500;
  const LIBRARY_MAX_PAGES = 400;
  const ALLOWED_PARAMS = new Set([
    'q', 'sort_by', 'asset_formats', 'channels', 'min_unreal_engine_version',
    'max_unreal_engine_version', 'unreal_engine_target_platforms',
    'unreal_engine_distribution_method', 'max_unity_version', 'listing_types',
    'categories', 'tags', 'styles', 'technical_features', 'licenses', 'sellers',
    'excluded_sellers', 'listing_content_type', 'bundle_id', 'bundle_member',
    'is_discounted', 'min_discount_percentage', 'min_average_rating',
    'max_average_rating', 'min_review_count', 'min_polygons_count',
    'max_polygons_count', 'min_file_size', 'max_file_size', 'published_since',
    'is_ai_generated', 'is_ai_forbidden'
  ]);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  class FabApiError extends Error {
    constructor(message, status = 0, retryAfter = 0) {
      super(message);
      this.name = 'FabApiError';
      this.status = status;
      this.retryAfter = retryAfter;
    }
  }

  function scopeParams() {
    const current = new URLSearchParams(location.search);
    const params = new URLSearchParams();
    for (const [key, value] of current.entries()) {
      if (ALLOWED_PARAMS.has(key)) params.append(key, value);
    }
    params.set('is_free', 'true');
    params.set('sort_by', params.get('sort_by') || '-firstPublishedAt');
    params.set('count', String(PAGE_SIZE));
    return params;
  }

  function scopeKey() {
    const params = scopeParams();
    params.delete('count');
    return params.toString();
  }

  function emptyState(key) {
    return {
      scopeKey: key,
      cursor: null,
      endReached: false,
      pages: 0,
      items: [],
      known: {},
      activity: [],
      activeUid: null,
      stats: {
        found: 0,
        free: 0,
        queued: 0,
        completed: 0,
        added: 0,
        owned: 0,
        detectedOnFab: 0,
        manualConfirmed: 0,
        skippedBundles: 0,
        visibleChecked: 0
      },
      lastSearchAt: 0,
      lastMessage: 'Pronto para analisar o catálogo gratuito.',
      updatedAt: new Date().toISOString()
    };
  }

  function readActivePointer() {
    try {
      const pointer = JSON.parse(localStorage.getItem(ACTIVE_POINTER_KEY) || 'null');
      if (!pointer || typeof pointer.scopeKey !== 'string' || typeof pointer.uid !== 'string' || typeof pointer.fabUrl !== 'string') return null;
      return pointer;
    } catch {
      return null;
    }
  }

  function initialScopeKey() {
    const currentKey = scopeKey();
    // A product detail page has a different query string from the search page.
    // Reuse the exact search queue that opened this product, but only when the
    // current URL matches the saved active-product pointer.
    if (!location.pathname.startsWith('/search')) {
      const pointer = readActivePointer();
      if (pointer && normalizedPath(pointer.fabUrl) === normalizedPath(location.href)) return pointer.scopeKey;
    }
    return currentKey;
  }

  function loadState() {
    const key = initialScopeKey();
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.scopeKey === key && Array.isArray(parsed.items)) {
          const fresh = emptyState(key);
          const merged = { ...fresh, ...parsed, stats: { ...fresh.stats, ...(parsed.stats || {}) } };
          merged.items = merged.items.map((item) => ({
            ...item,
            status: ['pending', 'added', 'owned', 'skipped'].includes(item.status) ? item.status : 'pending'
          }));
          merged.known = merged.known && typeof merged.known === 'object' ? merged.known : {};
          merged.activity = Array.isArray(merged.activity) ? merged.activity.slice(0, 40) : [];
          migrateUnverifiedOwnership(merged);
          recalculateStatusStats(merged);
          return merged;
        }
      }
    } catch { /* inicia um estado novo se o cache estiver inválido */ }
    return emptyState(key);
  }

  function migrateUnverifiedOwnership(target) {
    if (!target || !Array.isArray(target.items)) return 0;
    let reopened = 0;
    for (const item of target.items) {
      // v0.9.0 could be reloaded after persisting claimAttemptAt but before
      // receiving a response. Treat that old intent as ambiguous so v0.9.1
      // reconciles ownership rather than accidentally repeating the POST.
      if (item.claimAttemptAt && item.claimAttemptSource === 'fab_api_auto' && !item.claimState && item.status === 'pending') {
        item.claimState = 'awaiting_confirmation';
        item.statusReason = 'Tentativa da versão 0.9.0 recuperada. A propriedade será verificada antes de qualquer outra ação; o POST não será repetido automaticamente.';
        reopened += 1;
      }
      if (item.status === 'added') {
        if (!['fab_ui_auto', 'fab_api_auto'].includes(item.statusSource)) item.statusSource = 'manual';
        continue;
      }
      if (item.status !== 'owned') continue;
      if (item.statusSource === 'fab_ui' || item.statusSource === 'fab_api') continue;

      // Older builds could classify a product as owned from a broad ancestor
      // containing a neighbouring card's badge. Keep only explicit user marks;
      // revalidate all automatically/ambiguously detected ownership signals.
      const reason = String(item.statusReason || '');
      if (reason.includes('Marcado manualmente como já possuído')) {
        item.statusSource = 'manual';
      } else {
        item.status = 'pending';
        item.statusSource = '';
        delete item.completedAt;
        item.statusReason = 'Reaberto para verificação: sinal de propriedade de uma versão anterior não era suficientemente específico.';
        target.known[item.uid] = 'pending';
        if (target.activeUid === item.uid) target.activeUid = null;
        reopened += 1;
      }
    }
    if (reopened) {
      target.lastMessage = `${reopened} itens foram reabertos para verificação porque a versão anterior podia confundir cards próximos. Nenhuma aquisição foi realizada.`;
    }
    return reopened;
  }

  function recordActivity(level, message, item = null) {
    if (!state || typeof state !== 'object') return;
    if (!Array.isArray(state.activity)) state.activity = [];
    state.activity.unshift({
      id: (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`),
      at: new Date().toISOString(),
      level: ['success', 'warning', 'error', 'info'].includes(level) ? level : 'info',
      uid: item?.uid || null,
      title: item?.title || null,
      message: String(message || '').slice(0, 500)
    });
    state.activity = state.activity.slice(0, 40);
  }

  function recalculateStatusStats(target = state) {
    if (!target || !target.stats || !Array.isArray(target.items)) return;
    const counts = target.items.reduce((acc, item) => {
      acc[item.status] = (acc[item.status] || 0) + 1;
      return acc;
    }, {});
    target.stats.queued = counts.pending || 0;
    target.stats.added = counts.added || 0;
    target.stats.owned = counts.owned || 0;
    target.stats.detectedOnFab = target.items.filter((item) => item.status === 'owned' && ['fab_ui', 'fab_api'].includes(item.statusSource)).length;
    target.stats.manualConfirmed = target.items.filter((item) =>
      item.statusSource === 'manual' && (item.status === 'owned' || item.status === 'added')
    ).length;
    target.stats.completed = target.stats.added + target.stats.owned;
  }

  function emptyLibraryInventory() {
    return {
      items: [],
      nextUrl: LIBRARY_START_URL,
      pages: 0,
      complete: false,
      status: 'not_started',
      lastSyncAt: null,
      updatedAt: null,
      unidentifiedItems: 0,
      totalRecordsSeen: 0,
      seenCursors: [],
      error: ''
    };
  }

  function loadLibraryInventory() {
    try {
      const raw = localStorage.getItem(LIBRARY_STORAGE_KEY);
      if (!raw) return emptyLibraryInventory();
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.items)) return emptyLibraryInventory();
      const byId = new Map();
      for (const item of parsed.items) {
        if (item && typeof item.uid === 'string' && item.uid) byId.set(item.uid, item);
      }
      return {
        ...emptyLibraryInventory(),
        ...parsed,
        items: [...byId.values()],
        nextUrl: typeof parsed.nextUrl === 'string' ? parsed.nextUrl : null,
        pages: Number.isFinite(parsed.pages) ? parsed.pages : 0,
        complete: parsed.complete === true,
        unidentifiedItems: Number.isFinite(parsed.unidentifiedItems) ? parsed.unidentifiedItems : 0,
        totalRecordsSeen: Number.isFinite(parsed.totalRecordsSeen) ? parsed.totalRecordsSeen : (Array.isArray(parsed.items) ? parsed.items.length : 0),
        seenCursors: Array.isArray(parsed.seenCursors) ? parsed.seenCursors.filter((value) => typeof value === 'string') : []
      };
    } catch {
      return emptyLibraryInventory();
    }
  }

  function markLibraryInventoryStale() {
    if (libraryInventory.status === 'complete') {
      libraryInventory.status = 'stale';
      libraryInventory.error = 'Há aquisições posteriores à última sincronização. Sincronize novamente para atualizar o total.';
      saveLibraryInventory();
    }
  }

  function saveLibraryInventory() {
    libraryInventory.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(libraryInventory));
    } catch (error) {
      libraryInventory.error = `Falha ao salvar a sincronização local: ${error.message}`;
    }
    render();
  }

  function safeLibraryNextUrl(value) {
    if (!value) return null;
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== location.origin || url.pathname !== '/i/library/search') {
        throw new Error('A paginação retornou um endereço inesperado; a sincronização foi interrompida por segurança.');
      }
      return `${url.pathname}${url.search}`;
    } catch (error) {
      if (error instanceof TypeError) throw new Error('A Fab retornou um cursor de paginação inválido.');
      throw error;
    }
  }

  function normalizeLibraryItem(raw) {
    const listing = raw?.listing || {};
    const uid = String(raw?.uid || listing.uid || '').trim();
    if (!uid) return null;
    const publisher = listing.publisher?.sellerName || listing.publisher?.name || '';
    const license = raw?.entitlement?.licenses?.[0]?.name || '';
    const listingUid = String(listing.uid || '').trim();
    const url = raw?.isActiveInLive && listingUid
      ? `https://www.fab.com/listings/${encodeURIComponent(listingUid)}`
      : `https://www.fab.com/library/assets/${encodeURIComponent(uid)}`;
    return {
      uid,
      title: String(listing.title || raw.title || '(Produto sem título)'),
      type: String(listing.listingType || raw.listingType || ''),
      publisher: String(publisher),
      license: String(license),
      addedAt: String(raw.createdAt || ''),
      url
    };
  }

  async function fetchLibraryPage(url) {
    const safeUrl = safeLibraryNextUrl(url);
    if (!safeUrl) throw new Error('A paginação da biblioteca foi encerrada.');
    const response = await fetch(safeUrl, {
      method: 'GET',
      credentials: 'include',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest'
      },
      cache: 'no-store'
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('A Fab recusou a consulta à biblioteca (HTTP ' + response.status + '). Confirme se você está conectado à conta correta e tente novamente.');
    }
    if (response.status === 429) {
      throw new Error('A Fab aplicou limite de requisições (HTTP 429). A sincronização foi pausada e poderá ser retomada mais tarde.');
    }
    if (!response.ok) throw new Error(`Falha ao consultar a biblioteca (HTTP ${response.status}).`);
    const data = await response.json().catch(() => null);
    if (!data || !Array.isArray(data.results)) {
      throw new Error('A resposta da biblioteca não contém a lista esperada de produtos. Nenhum total foi marcado como completo.');
    }
    return data;
  }

  async function syncRealLibrary() {
    if (librarySyncing) return;
    if (!confirm('Sincronizar a biblioteca real desta conta Fab?\n\nA extensão fará consultas GET somente de leitura à listagem de produtos adquiridos, usando sua sessão atual do site. Não adicionará, removerá nem alterará produtos.')) return;

    if (!libraryInventory.complete && libraryInventory.status === 'paused' && libraryInventory.nextUrl) {
      libraryInventory.status = 'syncing';
    } else {
      libraryInventory = emptyLibraryInventory();
      libraryInventory.status = 'syncing';
    }

    librarySyncing = true;
    libraryStopRequested = false;
    libraryInventory.error = '';
    saveLibraryInventory();
    state.lastMessage = 'Sincronizando a biblioteca real da conta. A contagem só será considerada completa após percorrer todas as páginas.';
    saveState();

    const seenNext = new Set(libraryInventory.seenCursors || []);
    let pagesThisRun = 0;
    try {
      while (libraryInventory.nextUrl && !libraryStopRequested && pagesThisRun < LIBRARY_MAX_PAGES) {
        const pageUrl = safeLibraryNextUrl(libraryInventory.nextUrl);
        if (!pageUrl || seenNext.has(pageUrl)) {
          throw new Error('A Fab retornou um cursor repetido. A sincronização foi interrompida para evitar uma contagem incorreta.');
        }
        seenNext.add(pageUrl);

        const data = await fetchLibraryPage(pageUrl);
        const existing = new Map(libraryInventory.items.map((item) => [item.uid, item]));
        let unidentified = 0;
        for (const raw of data.results) {
          const item = normalizeLibraryItem(raw);
          if (!item) {
            unidentified += 1;
            continue;
          }
          if (!existing.has(item.uid)) existing.set(item.uid, item);
        }
        libraryInventory.items = [...existing.values()];
        libraryInventory.unidentifiedItems += unidentified;
        libraryInventory.totalRecordsSeen += data.results.length;
        libraryInventory.seenCursors = [...new Set([...(libraryInventory.seenCursors || []), pageUrl])];
        libraryInventory.pages += 1;
        pagesThisRun += 1;
        libraryInventory.nextUrl = safeLibraryNextUrl(data.next || null);
        libraryInventory.complete = !libraryInventory.nextUrl;
        libraryInventory.status = libraryInventory.complete ? 'complete' : 'syncing';
        libraryInventory.lastSyncAt = libraryInventory.complete ? new Date().toISOString() : libraryInventory.lastSyncAt;
        saveLibraryInventory();

        state.lastMessage = `Biblioteca: ${libraryInventory.items.length} produtos únicos encontrados em ${libraryInventory.pages} páginas${libraryInventory.unidentifiedItems ? `; ${libraryInventory.unidentifiedItems} registros sem identificador` : ''}.`;
        saveState();

        if (libraryInventory.nextUrl && !libraryStopRequested && pagesThisRun < LIBRARY_MAX_PAGES) {
          await sleep(LIBRARY_REQUEST_INTERVAL_MS);
        }
      }

      if (libraryStopRequested) {
        libraryInventory.status = 'paused';
        state.lastMessage = `Sincronização pausada pelo usuário. ${libraryInventory.items.length} produtos únicos lidos; use “Continuar sincronização” para retomar.`;
      } else if (libraryInventory.nextUrl && pagesThisRun >= LIBRARY_MAX_PAGES) {
        libraryInventory.status = 'paused';
        state.lastMessage = `Limite de segurança de ${LIBRARY_MAX_PAGES} páginas atingido. O resultado é parcial; você pode continuar a sincronização.`;
      } else if (libraryInventory.complete) {
        libraryInventory.status = 'complete';
        libraryInventory.lastSyncAt = new Date().toISOString();
        state.lastMessage = `Sincronização concluída: ${libraryInventory.items.length} produtos únicos encontrados na biblioteca real da conta.`;
        recordActivity('success', state.lastMessage);
      }
    } catch (error) {
      libraryInventory.status = 'paused';
      libraryInventory.error = error.message || String(error);
      state.lastMessage = `${libraryInventory.error} Foram preservados ${libraryInventory.items.length} registros para possível retomada.`;
      recordActivity('warning', state.lastMessage);
    } finally {
      librarySyncing = false;
      libraryStopRequested = false;
      saveLibraryInventory();
      saveState();
    }
  }

  function stopLibrarySync() {
    if (!librarySyncing) return;
    libraryStopRequested = true;
    state.lastMessage = 'Parada solicitada. A página atual será concluída antes de pausar a sincronização da biblioteca.';
    saveState();
  }

  function formatLibrarySyncMeta() {
    if (libraryInventory.status === 'not_started') return 'Ainda não sincronizada — clique para consultar seus produtos adquiridos.';
    const base = `${libraryInventory.pages} páginas consultadas`;
    if (libraryInventory.status === 'complete') {
      const when = libraryInventory.lastSyncAt ? new Date(libraryInventory.lastSyncAt).toLocaleString() : '';
      return `Sincronização completa · ${base}${when ? ` · ${when}` : ''}${libraryInventory.unidentifiedItems ? ` · ${libraryInventory.unidentifiedItems} registros sem ID` : ''}`;
    }
    if (libraryInventory.status === 'stale') {
      const when = libraryInventory.lastSyncAt ? new Date(libraryInventory.lastSyncAt).toLocaleString() : '';
      return `Contagem desatualizada por novas aquisições · última leitura: ${base}${when ? ` · ${when}` : ''} · sincronize novamente`;
    }
    if (libraryInventory.status === 'syncing') return `Sincronizando · ${base} · resultado provisório`;
    return `Parcial · ${base} · ${libraryInventory.nextUrl ? 'pode continuar' : 'requer nova sincronização'}`;
  }

  let state = loadState();
  let scanning = false;
  let stopRequested = false;
  let host;
  let ui;
  let continuousAdvanceTimer = null;
  let librarySyncing = false;
  let libraryStopRequested = false;
  let autoAcquireInFlight = false;
  let diagnosticInFlight = false;
  let autoStopRequested = localStorage.getItem(AUTO_STOP_REQUESTED_KEY) === 'true';
  let libraryInventory = loadLibraryInventory();

  function saveState() {
    recalculateStatusStats();
    state.updatedAt = new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_PREFIX + state.scopeKey, JSON.stringify(state));
    } catch (error) {
      state.lastMessage = `Não foi possível salvar o progresso: ${error.message}`;
    }
    render();
  }

  async function searchApi() {
    const params = scopeParams();
    if (state.cursor) params.set('cursor', state.cursor);
    const response = await fetch(`${API}?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });
    const retryHeader = response.headers.get('Retry-After');
    const retryAfter = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : 0;
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 429) {
        const wait = retryAfter ? `${retryAfter}s` : 'tempo progressivo';
        throw new FabApiError(`A API oficial aplicou limite de requisições (HTTP 429). Aguarde ${wait} e retome depois.`, 429, retryAfter);
      }
      if (response.status === 403) {
        throw new FabApiError('A API oficial da Fab recusou esta pesquisa (HTTP 403).', 403);
      }
      throw new FabApiError(`A pesquisa na API oficial falhou (HTTP ${response.status}).`, response.status);
    }
    if (!data || !Array.isArray(data.results)) {
      throw new FabApiError('A resposta da API não contém uma lista de produtos.');
    }
    return data;
  }

  function productUrl(row) {
    if (typeof row.fabUrl === 'string') {
      try {
        const parsed = new URL(row.fabUrl, location.origin);
        if (parsed.origin === 'https://www.fab.com') return parsed.href;
      } catch { /* URL inválida */ }
    }
    return '';
  }

  function addSearchResults(rows) {
    const requestedSellers = scopeParams().getAll('sellers');
    for (const row of rows) {
      if (!row?.uid || state.known[row.uid]) continue;
      const sellerId = row.user?.sellerId || '';
      if (requestedSellers.length && !requestedSellers.includes(sellerId)) continue;

      state.stats.found += 1;
      if (row.isFree !== true) continue;
      state.stats.free += 1;
      const url = productUrl(row);
      if (!url) continue;

      // Na Fab Agent API, productType=null identifica bundles.
      if (row.productType === null || row.listingContentType === 'bundle') {
        state.stats.skippedBundles += 1;
        state.known[row.uid] = 'bundle_skipped';
        continue;
      }

      state.items.push({
        uid: row.uid,
        title: row.title || 'Produto sem título',
        seller: row.user?.sellerName || 'Vendedor não informado',
        sellerId,
        listingType: row.listingType || row.productType || 'Não classificado',
        fabUrl: url,
        isMature: row.isMature === true,
        status: 'pending',
        opened: 0,
        firstSeenAt: new Date().toISOString()
      });
      state.known[row.uid] = 'pending';
    }
    recalculateStatusStats();
  }

  function normalizedText(value) {
    return String(value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizedPath(value) {
    try {
      const url = new URL(value, location.origin);
      if (url.origin !== 'https://www.fab.com') return '';
      return url.pathname.replace(/\/+$/, '').toLowerCase();
    } catch {
      return '';
    }
  }

  const OWNED_MARKERS = [
    'saved in my library',
    'in my library',
    'already in your library',
    'in your library',
    'added to my library',
    'saved to library',
    'salvo em minha biblioteca',
    'salvo na minha biblioteca',
    'ja esta na sua biblioteca',
    'adicionado a minha biblioteca',
    'na minha biblioteca'
  ];

  function hasOwnedMarker(text) {
    const normalized = normalizedText(text);
    return OWNED_MARKERS.some((marker) => normalized.includes(marker));
  }

  function containsCompactOwnedMarker(root) {
    if (!root || !root.querySelectorAll) return false;
    const elements = [root, ...root.querySelectorAll('span, strong, p, div, button, a, label')];
    return elements.some((element) => {
      const text = normalizedText(element.innerText || element.textContent || '');
      if (!text || text.length > 180) return false;
      return hasOwnedMarker(text);
    });
  }

  function findCardForItem(item, anchors) {
    const targetPath = normalizedPath(item.fabUrl);
    const targetTitle = normalizedText(item.title);
    const targetSeller = normalizedText(item.seller);
    if (!targetPath) return null;

    const candidates = anchors.filter((anchor) => {
      const href = normalizedPath(anchor.href || anchor.getAttribute('href') || '');
      return href === targetPath;
    });

    for (const anchor of candidates) {
      let node = anchor;
      for (let depth = 0; depth < 8 && node; depth += 1, node = node.parentElement) {
        const text = normalizedText(node.innerText || node.textContent || '');
        if (!text || text.length > 1800) break;
        const containsTitle = !targetTitle || text.includes(targetTitle);
        const containsSeller = !targetSeller || text.includes(targetSeller);
        if (!containsTitle || !containsSeller || !containsCompactOwnedMarker(node)) continue;

        // A candidate card must contain the target listing link and no link to
        // a different listing. This prevents a sibling/parent grid from lending
        // its ownership badge to the current product.
        const listingPaths = new Set(
          Array.from(node.querySelectorAll('a[href]'))
            .map((link) => normalizedPath(link.href || link.getAttribute('href') || ''))
            .filter((path) => path.startsWith('/listings/'))
        );
        if (listingPaths.size === 1 && listingPaths.has(targetPath)) return node;
      }
    }
    return null;
  }

  function clearActivePointerFor(uid) {
    const pointer = readActivePointer();
    if (pointer && pointer.uid === uid) localStorage.removeItem(ACTIVE_POINTER_KEY);
  }

  function currentProductHasOwnedMarker(item) {
    const primaryHeading = document.querySelector('main h1, h1');
    if (!primaryHeading) return false;

    const actionMarkers = [
      'download', 'baixar', 'view in my library', 'ver na minha biblioteca',
      'visualize in launcher', 'visualizar no iniciador'
    ];
    const markerElements = Array.from(document.querySelectorAll('main span, main strong, main p, main div, main button, main a, span, strong, p, div, button, a'))
      .filter((element) => {
        const text = normalizedText(element.innerText || element.textContent || '');
        return text && text.length <= 180 && hasOwnedMarker(text);
      });

    for (const marker of markerElements) {
      let node = marker;
      for (let depth = 0; depth < 10 && node; depth += 1, node = node.parentElement) {
        const text = normalizedText(node.innerText || node.textContent || '');
        if (!text || text.length > 2200) break;
        if (!node.contains(primaryHeading)) continue;
        const hasDetailAction = actionMarkers.some((action) => text.includes(action));
        const hasExpectedSeller = !item.seller || text.includes(normalizedText(item.seller));
        if (hasDetailAction && hasExpectedSeller && containsCompactOwnedMarker(node)) return true;
      }
    }
    return false;
  }

  function isContinuousModeEnabled() {
    return localStorage.getItem(CONTINUOUS_MODE_KEY) === 'true';
  }

  function toggleContinuousMode() {
    const enabled = !isContinuousModeEnabled();
    if (enabled) {
      localStorage.setItem(CONTINUOUS_MODE_KEY, 'true');
      state.lastMessage = 'Modo contínuo assistido ativado. Após a confirmação da aquisição pela Fab, o próximo produto pendente será aberto automaticamente.';
    } else {
      localStorage.removeItem(CONTINUOUS_MODE_KEY);
      if (continuousAdvanceTimer !== null) {
        clearTimeout(continuousAdvanceTimer);
        continuousAdvanceTimer = null;
      }
      state.lastMessage = 'Modo contínuo assistido desativado. A navegação será manual.';
    }
    saveState();
  }

  function scheduleContinuousAdvance() {
    if ((!isContinuousModeEnabled() && !isAutoAcquisitionEnabled()) || continuousAdvanceTimer !== null) return;
    const run = loadAutoRun();
    if (isAutoAcquisitionEnabled() && run && run.limit > 0 && run.done >= run.limit) {
      finishAutoAcquisition('complete', `Lote concluído: ${run.done} aquisições foram confirmadas nesta execução. Altere o limite para continuar; use 0 para processar todos os pendentes.`);
      return;
    }
    const delaySeconds = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(AUTO_ADVANCE_DELAY_MS / 1000);
    state.lastMessage = `Aquisição confirmada. Próximo produto será aberto em ${delaySeconds} segundos…`;
    saveState();
    continuousAdvanceTimer = window.setTimeout(() => {
      continuousAdvanceTimer = null;
      if (!isContinuousModeEnabled() && !isAutoAcquisitionEnabled()) return;
      refreshStateFromStorage();
      openNext();
    }, AUTO_ADVANCE_DELAY_MS);
  }

  function loadAutoRun() {
    try {
      const run = JSON.parse(localStorage.getItem(AUTO_RUN_KEY) || 'null');
      if (!run || !Number.isFinite(run.limit) || !Number.isFinite(run.done)) return null;
      // Migrate an in-progress v0.9.0 run without resetting its limit or count.
      let migrated = false;
      if (!run.id) {
        run.id = `migrated-${run.startedAt || Date.now()}`;
        run.phase = run.phase || 'idle';
        migrated = true;
      }
      if (!Array.isArray(run.countedUids)) {
        run.countedUids = [];
        migrated = true;
      }
      if (migrated) saveAutoRun(run);
      return run;
    } catch {
      return null;
    }
  }

  function saveAutoRun(run) {
    try { localStorage.setItem(AUTO_RUN_KEY, JSON.stringify(run)); } catch { /* mantém estado em memória */ }
  }

  function belongsToCurrentAutoRun(item, run = loadAutoRun()) {
    return Boolean(item && item.claimAttemptSource === 'fab_api_auto' && item.claimRunId && run?.id && item.claimRunId === run.id);
  }

  function recordAutoAcquisitionSuccess(item) {
    if (!item || item.statusSource !== 'fab_api_auto') return;
    const run = loadAutoRun();
    if (!run || !run.id || item.claimRunId !== run.id) return;
    run.countedUids = Array.isArray(run.countedUids) ? run.countedUids : [];
    if (item.lastCountedRunId === run.id || run.countedUids.includes(item.uid)) return;
    run.countedUids.push(item.uid);
    run.done = Math.max(0, Number(run.done) || 0) + 1;
    run.lastSuccessAt = new Date().toISOString();
    run.lastUid = item.uid;
    item.lastCountedRunId = run.id;
    saveAutoRun(run);
  }

  function isAutoAcquisitionEnabled() {
    return localStorage.getItem(AUTO_ACQUIRE_KEY) === 'true';
  }

  function isAutoStopRequested() {
    return autoStopRequested || localStorage.getItem(AUTO_STOP_REQUESTED_KEY) === 'true';
  }

  function setAutoAcquisitionEnabled(enabled) {
    if (enabled) localStorage.setItem(AUTO_ACQUIRE_KEY, 'true');
    else localStorage.removeItem(AUTO_ACQUIRE_KEY);
    render();
  }

  function finishAutoAcquisition(status, message) {
    const run = loadAutoRun();
    if (run) {
      run.status = status;
      run.phase = 'idle';
      if (status === 'complete') run.finishedAt = new Date().toISOString();
      if (status === 'stopped') run.stoppedAt = new Date().toISOString();
      if (status === 'paused') run.pausedAt = new Date().toISOString();
      saveAutoRun(run);
    }
    autoStopRequested = false;
    localStorage.removeItem(AUTO_STOP_REQUESTED_KEY);
    setAutoAcquisitionEnabled(false);
    if (continuousAdvanceTimer !== null) {
      clearTimeout(continuousAdvanceTimer);
      continuousAdvanceTimer = null;
    }
    if (message) {
      state.lastMessage = message;
      if (status === 'complete' || status === 'stopped') {
        recordActivity(status === 'complete' ? 'success' : 'info', message);
      }
      saveState();
    }
  }

  function stopAutoAcquisition(message) {
    const run = loadAutoRun();
    const sharedRunActive = isAutoAcquisitionEnabled() && run?.status === 'running';
    // The run flag is shared by Fab tabs. A Stop click in another tab must
    // request a coordinated stop rather than clearing the flag before the
    // worker tab has reconciled its in-flight POST.
    if (autoAcquireInFlight || sharedRunActive) {
      autoStopRequested = true;
      localStorage.setItem(AUTO_STOP_REQUESTED_KEY, 'true');
      if (message) {
        state.lastMessage = `${message} Aguardando a guia de execução reconciliar o produto atual antes de parar.`;
        saveState();
      }
      render();
      return;
    }
    finishAutoAcquisition('stopped', message);
  }

  function startAutoAcquisition() {
    refreshStateFromStorage();
    if (!location.pathname.startsWith('/search')) {
      state.lastMessage = 'Para executar a aquisição em lote, volte à página de pesquisa da Fab. A fila será processada sem abrir uma página para cada produto.';
      saveState();
      return;
    }
    if (scanning || librarySyncing || diagnosticInFlight) {
      state.lastMessage = 'Aguarde a análise, sincronização ou diagnóstico atual terminar antes de iniciar as aquisições.';
      saveState();
      return;
    }
    const pending = state.items.filter((item) => item.status === 'pending').length;
    const unresolved = state.items.filter((item) => item.status === 'pending' && ['submitted', 'awaiting_confirmation'].includes(item.claimState));
    if (unresolved.length) {
      state.activeUid = unresolved[0].uid;
      state.lastMessage = `${unresolved.length} produto(s) têm uma solicitação anterior sem confirmação. Confira “${unresolved[0].title}” na Fab; os botões de marcação manual foram habilitados para registrar o resultado. A extensão não repetirá POSTs ambíguos.`;
      saveState();
      return;
    }
    if (!pending) {
      state.lastMessage = 'Não há produtos pendentes. Analise primeiro o catálogo gratuito.';
      saveState();
      return;
    }
    if (!getCsrfToken()) {
      state.lastMessage = 'Não foi possível localizar o token de segurança da Fab. Atualize a página, confirme que está conectado e tente novamente.';
      saveState();
      return;
    }
    const requestedLimit = Math.max(0, Math.min(5000, Number(ui.autoLimit.value) || 0));
    const effectiveLimit = requestedLimit === 0 ? pending : Math.min(pending, requestedLimit);
    const accepted = confirm(
      `Iniciar aquisição automática de até ${effectiveLimit} produtos gratuitos pendentes?\n\n` +
      'PROTEÇÕES:\n' +
      '• Cada produto será consultado novamente na Fab antes da inclusão.\n' +
      '• Somente uma licença com preço atual explicitamente igual a zero será usada.\n' +
      '• A propriedade será verificada na biblioteca da sua conta antes e depois da solicitação.\n' +
      '• Não serão processados produtos pagos, bundles, carrinho ou checkout.\n' +
      '• Em erros de autenticação, limite de requisições ou resposta inesperada, a execução será pausada.\n' +
      '• O intervalo entre o processamento de cada produto será de 2,5 segundos.\n\n' +
      'A inclusão usa uma rota interna não documentada publicamente pela Fab, autenticada pela sua sessão atual. Deseja continuar?'
    );
    if (!accepted) return;

    autoStopRequested = false;
    localStorage.removeItem(AUTO_STOP_REQUESTED_KEY);
    saveAutoRun({ id: (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`), mode: 'fab_api_v1', scopeKey: state.scopeKey, limit: requestedLimit, done: 0, countedUids: [], startedAt: new Date().toISOString(), status: 'running', phase: 'idle' });
    localStorage.removeItem(CONTINUOUS_MODE_KEY);
    state.activeUid = null;
    localStorage.removeItem(ACTIVE_POINTER_KEY);
    setAutoAcquisitionEnabled(true);
    state.lastMessage = `Aquisição automática iniciada: ${effectiveLimit} produtos na fila. O processamento ocorrerá nesta página, sem abrir novas guias.`;
    recordActivity('info', state.lastMessage);
    saveState();
    void runAutoAcquisitionQueue();
  }

  function stopAutoAcquisitionFromButton() {
    stopAutoAcquisition('Parada solicitada. Nenhum novo produto será iniciado; se a solicitação atual já tiver sido enviada, a extensão concluirá a verificação de propriedade antes de encerrar.');
  }


  async function diagnoseAutoAcquisition() {
    if (!location.pathname.startsWith('/search')) {
      state.lastMessage = 'Abra a página de pesquisa da Fab para executar o diagnóstico.';
      saveState();
      return;
    }
    if (autoAcquireInFlight || librarySyncing || scanning || diagnosticInFlight) {
      state.lastMessage = 'Aguarde a operação atual terminar antes de executar o diagnóstico.';
      saveState();
      return;
    }
    const item = state.items.find((entry) => entry.status === 'pending');
    if (!item) {
      state.lastMessage = 'Não há produto pendente para testar. Analise primeiro o catálogo gratuito.';
      saveState();
      return;
    }
    diagnosticInFlight = true;
    ui.diagnose.disabled = true;
    state.lastMessage = `Diagnóstico somente de leitura: consultando “${item.title}”… nenhuma aquisição será feita.`;
    saveState();
    try {
      if (!getCsrfToken()) throw new Error('Token CSRF não encontrado no navegador. Atualize a página e confirme o login.');
      const ownership = await fetchAccountListingState(item.uid);
      const details = await fetchListingDetailsForClaim(item.uid);
      const offer = selectFreeLicense(details);
      const licenseSummary = details.licenses.map((license) => {
        const tier = license?.priceTier || license?.price_tier || license || {};
        const price = numericFabPrice(tier.discountedPrice) ?? numericFabPrice(tier.promotionalPrice) ?? numericFabPrice(tier.price);
        const offerId = license?.offerId || license?.offer_id || license?.id || license?.uid || license?.listingLicenseId;
        return `${license?.name || license?.slug || 'sem nome'}: preço=${price === null ? 'não reconhecido' : price}; offer=${offerId ? 'sim' : 'não'}`;
      }).slice(0, 3).join(' | ');
      state.lastMessage = ownership.acquired
        ? `Diagnóstico: “${item.title}” já está na biblioteca. Rota de propriedade e detalhes responderam. Nenhuma aquisição foi feita.`
        : offer
          ? `Diagnóstico aprovado: CSRF encontrado; propriedade=livre (nenhum registro adquirido para este UID); ${details.licenses.length} licença(s); oferta zero encontrada (${offer.licenseName}). ${licenseSummary}. Nenhuma aquisição foi feita.`
          : `Diagnóstico parcial: propriedade=livre; ${details.licenses.length} licença(s), mas nenhuma oferta com preço zero reconhecível. ${licenseSummary}. Nenhuma aquisição foi feita.`;
    } catch (error) {
      state.lastMessage = `Diagnóstico falhou: ${error?.message || String(error)} Nenhuma aquisição foi tentada.`;
    } finally {
      saveState();
      diagnosticInFlight = false;
      ui.diagnose.disabled = false;
      render();
    }
  }

  function getCsrfToken() {
    const names = ['fab_csrftoken', 'sb_csrftoken', 'csrftoken'];
    const cookieMap = new Map();
    for (const part of String(document.cookie || '').split(';')) {
      const index = part.indexOf('=');
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      cookieMap.set(name, value);
    }
    for (const name of names) {
      const raw = cookieMap.get(name);
      if (raw) {
        try { return decodeURIComponent(raw); } catch { return raw; }
      }
    }
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="xsrf-token"], meta[name="csrf"]');
    return meta?.getAttribute('content') || '';
  }

  function fabApiHeaders(extra = {}) {
    const headers = {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest'
    };
    const csrf = getCsrfToken();
    if (csrf) headers['X-CsrfToken'] = csrf;
    return { ...headers, ...extra };
  }

  async function fabFetch(url, options = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        ...options,
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('A Fab demorou demais para responder. A aquisição foi pausada sem repetir a solicitação.');
      throw new Error(`Falha de comunicação com a Fab: ${error?.message || error}`);
    } finally {
      window.clearTimeout(timeout);
    }
  }

  async function readFabJson(url, label) {
    const response = await fabFetch(url, { method: 'GET', headers: fabApiHeaders() });
    if (response.status === 401) throw new FabApiError(`Sessão da Fab expirada ao ${label} (HTTP 401). Entre novamente e retome.`, 401);
    if (response.status === 403) throw new FabApiError(`A Fab recusou a consulta ao ${label} (HTTP 403). A automação foi pausada.`, 403);
    if (response.status === 429) {
      const retryHeader = response.headers.get('Retry-After');
      const retryAfter = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : 0;
      throw new FabApiError(`A Fab limitou as consultas ao ${label} (HTTP 429)${retryAfter ? `; aguarde ${retryAfter}s` : ''}.`, 429, retryAfter);
    }
    if (!response.ok) throw new FabApiError(`Falha ao ${label} (HTTP ${response.status}).`, response.status);
    const text = await response.text();
    if (!text || !text.trim()) throw new Error(`A Fab retornou uma resposta vazia ao ${label}.`);
    try { return JSON.parse(text); }
    catch { throw new Error(`A Fab não retornou JSON válido ao ${label}. Pode haver uma tela de verificação ou uma mudança no site.`); }
  }

  async function fetchListingDetailsForClaim(uid) {
    if (!/^[a-f0-9-]{32,36}$/i.test(String(uid || ''))) {
      throw new Error('Identificador do produto inválido; aquisição bloqueada por segurança.');
    }
    const details = await readFabJson(`/i/listings/${encodeURIComponent(uid)}`, 'verificar preço e licenças do produto');
    const licenses = Array.isArray(details?.licenses)
      ? details.licenses
      : Array.isArray(details?.listing?.licenses) ? details.listing.licenses
        : Array.isArray(details?.offers) ? details.offers : [];
    if (!licenses.length) {
      const keys = details && typeof details === 'object' ? Object.keys(details).slice(0, 12).join(', ') : 'resposta não-objeto';
      throw new Error(`A Fab não retornou licenças/ofertas para este produto (campos recebidos: ${keys || 'nenhum'}). A aquisição foi bloqueada.`);
    }
    return { ...details, licenses };
  }

  function numericFabPrice(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const text = value.trim();
      if (/\d/.test(text) && !/[1-9]/.test(text)) return 0;
      const parsed = Number(text);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (value && typeof value === 'object') {
      for (const key of ['amount', 'value', 'price']) {
        const parsed = numericFabPrice(value[key]);
        if (parsed !== null) return parsed;
      }
    }
    return null;
  }

  function licenseHasCurrentZeroPrice(license) {
    const tier = license?.priceTier || license?.price_tier || license || {};
    // Use the most specific current/discounted field when it is numeric;
    // if that field is absent or unparseable, fall back to the next known price.
    const priceFields = [tier.discountedPrice, tier.promotionalPrice, tier.price]
      .map(numericFabPrice)
      .filter((value) => value !== null);
    return priceFields.length > 0 && priceFields[0] === 0;
  }

  function selectFreeLicense(details) {
    const licenses = Array.isArray(details?.licenses) ? details.licenses : [];
    const candidates = licenses.filter((license) => {
      const offerId = license?.offerId || license?.offer_id || license?.id || license?.uid || license?.listingLicenseId;
      return licenseHasCurrentZeroPrice(license) && typeof offerId === 'string' && offerId.trim().length > 0;
    });
    const priority = (license) => {
      const slug = normalizedText(license?.slug || license?.name || '');
      if (slug.includes('professional')) return 0;
      if (slug.includes('personal')) return 1;
      return 2;
    };
    candidates.sort((a, b) => priority(a) - priority(b));
    const selected = candidates[0];
    if (!selected) return null;
    return {
      offerId: String(selected.offerId || selected.offer_id || selected.id || selected.uid || selected.listingLicenseId),
      licenseName: String(selected.name || selected.slug || 'Licença gratuita'),
      verifiedPrice: 0
    };
  }

  function parseListingStatePayload(data, uid) {
    const normalizedUid = String(uid || '').toLowerCase();
    let rows = null;
    if (Array.isArray(data)) rows = data;
    else if (Array.isArray(data?.results)) rows = data.results;
    else if (Array.isArray(data?.states)) rows = data.states;
    else if (Array.isArray(data?.items)) rows = data.items;

    const row = rows
      ? rows.find((entry) => String(entry?.uid || entry?.listingId || entry?.listing_id || '').toLowerCase() === normalizedUid)
      : (data && typeof data === 'object' ? data : null);

    if (!row) return null;
    const acquired = row.acquired === true || Boolean(row.entitlementId || row.entitlement_id);
    if (row.acquired === false) return { acquired: false, entitlementId: row.entitlementId || row.entitlement_id || null };
    if (acquired) return { acquired: true, entitlementId: row.entitlementId || row.entitlement_id || null };
    return null;
  }

  async function fetchAccountListingState(uid) {
    const data = await readFabJson(
      `/i/users/me/listings-states?listing_ids=${encodeURIComponent(uid)}`,
      'consultar a propriedade do produto'
    );
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.results) ? data.results
        : Array.isArray(data?.states) ? data.states
          : Array.isArray(data?.items) ? data.items : null;

    if (rows) {
      const normalizedUid = String(uid || '').toLowerCase();
      const row = rows.find((entry) => String(entry?.uid || entry?.listingId || entry?.listing_id || '').toLowerCase() === normalizedUid);
      // Fab's plural listings-states response can be a sparse list of acquired
      // products only. A successful 200 response with no row for this UID means
      // it is not currently recorded as acquired; it must not block the claim.
      if (!row) return { acquired: false, entitlementId: null, stateSource: 'sparse-list-no-row' };
      const parsed = parseListingStatePayload([row], uid);
      if (parsed) return parsed;
      throw new Error('A Fab retornou um estado para este produto, mas sem acquired/entitlement interpretável. Nenhuma inclusão será enviada.');
    }

    // Some page versions may return a direct object rather than an array.
    const direct = parseListingStatePayload(data, uid) || (data && typeof data === 'object' && typeof data.acquired === 'boolean'
      ? { acquired: data.acquired || Boolean(data.entitlementId || data.entitlement_id), entitlementId: data.entitlementId || data.entitlement_id || null }
      : null);
    if (direct) return direct;
    throw new Error('A consulta de propriedade retornou um formato inesperado. A aquisição foi pausada.');
  }

  async function postAddToLibrary(uid, offerId) {
    const csrf = getCsrfToken();
    if (!csrf) throw new Error('Token CSRF da Fab não encontrado. Atualize a página e confirme que está conectado.');
    const body = new FormData();
    body.append('offer_id', offerId);
    const listingReferrer = new URL(`/listings/${encodeURIComponent(uid)}`, location.origin).href;
    const response = await fabFetch(`/i/listings/${encodeURIComponent(uid)}/add-to-library`, {
      method: 'POST',
      headers: fabApiHeaders({ Accept: '*/*' }),
      referrer: listingReferrer,
      referrerPolicy: 'strict-origin-when-cross-origin',
      body
    });
    const responseText = await response.text().catch(() => '');
    const responseUrl = (() => { try { return new URL(response.url).pathname; } catch { return ''; } })();
    if (responseUrl.includes('/login') || responseUrl.includes('/sign-in')) {
      throw new Error('A Fab redirecionou a solicitação para o login. Entre novamente antes de retomar.');
    }
    if ([200, 201, 202, 204].includes(response.status)) {
      if (responseText.trim().startsWith('<')) {
        throw new Error('A Fab respondeu com HTML em vez de confirmar a inclusão. Pode haver uma verificação de segurança; a automação foi pausada.');
      }
      return { accepted: true, status: response.status };
    }
    if (response.status === 401) throw new FabApiError('Sessão da Fab expirada (HTTP 401). Entre novamente e retome.', 401);
    if (response.status === 403) throw new FabApiError('A Fab recusou a inclusão (HTTP 403). A automação foi pausada; não tentarei contornar o bloqueio.', 403);
    if (response.status === 429) {
      const retryHeader = response.headers.get('Retry-After');
      const retryAfter = retryHeader && /^\d+$/.test(retryHeader) ? Number(retryHeader) : 0;
      throw new FabApiError(`A Fab limitou as inclusões (HTTP 429)${retryAfter ? `; aguarde ${retryAfter}s` : ''}. A automação foi pausada.`, 429, retryAfter);
    }
    if (response.status === 409 || /already|exists|already in library|ja esta na biblioteca|já está na biblioteca/i.test(responseText)) {
      return { accepted: false, already: true, status: response.status };
    }
    if (/eula|license agreement|licen[cç]a|consent|agree to/i.test(responseText)) {
      throw new FabApiError('A Fab exige uma confirmação adicional de licença/EULA para este produto. A automação foi pausada; abra o produto e conclua a confirmação diretamente no site.', response.status);
    }
    const detail = normalizedText(responseText).slice(0, 240);
    throw new FabApiError(`A Fab não aceitou a inclusão (HTTP ${response.status})${detail ? `: ${detail}` : ''}. O item continua pendente.`, response.status);
  }

  async function waitForAcquiredState(uid, attempts = 8) {
    let lastReadError = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const result = await fetchAccountListingState(uid);
        if (result.acquired) return true;
        lastReadError = null;
      } catch (error) {
        lastReadError = error;
      }
      if (attempt + 1 < attempts) await sleep(Math.min(2500, 900 + attempt * 350));
    }
    if (lastReadError) throw new Error(`A solicitação foi enviada, mas a confirmação de propriedade não pôde ser consultada: ${lastReadError.message}`);
    return false;
  }

  function markApiOwned(item, acquiredByThisRun) {
    item.status = acquiredByThisRun ? 'added' : 'owned';
    item.statusSource = acquiredByThisRun ? 'fab_api_auto' : 'fab_api';
    item.claimState = item.claimAttemptSource === 'fab_api_auto'
      ? 'confirmed'
      : (item.claimState || '');
    item.statusReason = acquiredByThisRun
      ? 'A Fab confirmou a propriedade na consulta da conta após a solicitação de inclusão.'
      : 'A consulta da Fab confirmou que este produto já estava adquirido nesta conta.';
    item.completedAt = new Date().toISOString();
    state.known[item.uid] = acquiredByThisRun ? 'added' : 'owned';
    if (state.activeUid === item.uid) state.activeUid = null;
    clearActivePointerFor(item.uid);
    if (acquiredByThisRun) {
      recordAutoAcquisitionSuccess(item);
      markLibraryInventoryStale();
    }
    state.lastMessage = acquiredByThisRun
      ? `Aquisição confirmada pela biblioteca da Fab: ${item.title}.`
      : `Produto já estava na biblioteca da Fab: ${item.title}.`;
    recordActivity(acquiredByThisRun ? 'success' : 'info', state.lastMessage, item);
    saveState();
  }

  function markApiSkipped(item, reason) {
    item.status = 'skipped';
    item.statusSource = 'fab_api';
    item.statusReason = reason;
    item.completedAt = new Date().toISOString();
    state.known[item.uid] = 'skipped';
    state.lastMessage = `${item.title}: ${reason}`;
    recordActivity('warning', state.lastMessage, item);
    saveState();
  }

  function updateAutoRunPhase(phase, item, message) {
    const run = loadAutoRun();
    if (run) {
      run.phase = phase;
      if (item?.uid) run.currentUid = item.uid;
      run.phaseUpdatedAt = new Date().toISOString();
      saveAutoRun(run);
    }
    if (message) {
      state.lastMessage = message;
      saveState();
    }
  }

  async function acquireOneFreeProduct(item) {
    if (/bundle/i.test(String(item.listingType || ''))) {
      markApiSkipped(item, 'Bundles não são processados por esta rotina de aquisição direta.');
      return 'skipped';
    }

    updateAutoRunPhase('checking_ownership', item, `Verificando se “${item.title}” já pertence à sua biblioteca…`);
    const before = await fetchAccountListingState(item.uid);
    const pendingClaimState = ['submitted', 'awaiting_confirmation'].includes(item.claimState);
    const priorManagerAttempt = item.claimAttemptSource === 'fab_api_auto' && pendingClaimState;

    if (before.acquired) {
      // Count only when the same active run initiated the POST. A delayed
      // confirmation from an older run is owned, not a new acquisition now.
      const currentRun = loadAutoRun();
      const acquiredByThisRun = priorManagerAttempt && belongsToCurrentAutoRun(item, currentRun);
      markApiOwned(item, acquiredByThisRun);
      return acquiredByThisRun ? 'added' : 'owned';
    }

    if (priorManagerAttempt) {
      // A prior POST can complete after a reload or a delayed server update.
      // Poll ownership before pausing, but never resend the ambiguous POST.
      updateAutoRunPhase('reconciling_previous_attempt', item, `Reconciliando uma solicitação anterior de “${item.title}”…`);
      const recovered = await waitForAcquiredState(item.uid, 8);
      if (recovered) {
        const currentRun = loadAutoRun();
        const acquiredByThisRun = belongsToCurrentAutoRun(item, currentRun);
        markApiOwned(item, acquiredByThisRun);
        return acquiredByThisRun ? 'added' : 'owned';
      }
      throw new Error(`“${item.title}” tem uma solicitação anterior enviada, mas a Fab ainda não confirma a propriedade após as consultas. Por segurança, não vou repetir o POST. Confira o produto na Fab; se já estiver na biblioteca, marque-o como adquirido. Se não estiver, resolva a tentativa pendente antes de iniciar outro lote.`);
    }

    if (isAutoStopRequested()) return 'stopped';

    const retryAfter = Date.parse(item.claimRetryAfterAt || '');
    if (item.claimState === 'rejected' && Number.isFinite(retryAfter) && retryAfter > Date.now()) {
      const remaining = Math.ceil((retryAfter - Date.now()) / 1000);
      throw new Error(`A Fab solicitou aguardar mais ${remaining} segundos antes de tentar novamente este produto.`);
    }

    updateAutoRunPhase('checking_license', item, `Verificando a licença e o preço atual de “${item.title}”…`);
    const details = await fetchListingDetailsForClaim(item.uid);
    const freeLicense = selectFreeLicense(details);
    if (!freeLicense) {
      markApiSkipped(item, 'Nenhuma licença com preço atual explicitamente igual a zero foi encontrada.');
      return 'skipped';
    }
    if (isAutoStopRequested()) return 'stopped';

    const run = loadAutoRun();
    // Save intent immediately before the POST. If the page closes here, the
    // next session will reconcile account ownership and will not blindly resend.
    item.claimAttemptAt = new Date().toISOString();
    item.claimAttemptSource = 'fab_api_auto';
    item.claimRunId = run?.id || '';
    item.claimState = 'submitted';
    item.claimLicense = freeLicense.licenseName;
    item.claimOfferId = freeLicense.offerId;
    item.claimRetryAfterAt = '';
    item.statusReason = 'Solicitação enviada/pendente de confirmação pela Fab.';
    updateAutoRunPhase('sending', item, `Solicitando a inclusão gratuita de “${item.title}” (${freeLicense.licenseName})…`);

    let postResult = null;
    let postError = null;
    try {
      postResult = await postAddToLibrary(item.uid, freeLicense.offerId);
      item.claimState = 'awaiting_confirmation';
      item.claimHttpStatus = postResult?.status ?? null;
      item.claimResponseAt = new Date().toISOString();
      item.statusReason = 'A Fab recebeu a solicitação; verificando a propriedade na conta.';
      saveState();
    } catch (error) {
      postError = error;
      const definitiveRejection = (error?.status >= 400 && error?.status < 500 && error?.status !== 408) ||
        /eula|license agreement|confirma[cç][aã]o adicional de licen[cç]a/i.test(error?.message || '');
      if (definitiveRejection) {
        item.claimState = 'rejected';
        item.claimRejectedAt = new Date().toISOString();
        if (error?.retryAfter > 0) item.claimRetryAfterAt = new Date(Date.now() + error.retryAfter * 1000).toISOString();
        item.statusReason = error.message || 'A Fab recusou a solicitação.';
      } else {
        // Network errors and server errors may occur after the server has
        // committed the request. Keep an unresolved marker to prevent duplicates.
        item.claimState = 'awaiting_confirmation';
        item.claimResponseAt = new Date().toISOString();
        item.statusReason = 'Resposta ambígua da Fab; reconciliando a propriedade sem reenviar o POST.';
      }
      saveState();
    }

    if (postError && item.claimState === 'rejected') {
      recordActivity('error', postError.message || 'A Fab recusou a solicitação.', item);
      saveState();
      throw postError;
    }

    updateAutoRunPhase('confirming', item, `Verificando na biblioteca se “${item.title}” foi adquirido…`);
    // A stop request does not cancel these checks: the server may already
    // have processed the POST. Finish reconciliation before ending the run.
    const confirmed = await waitForAcquiredState(item.uid, 8);
    if (confirmed) {
      item.claimState = 'confirmed';
      item.claimConfirmedAt = new Date().toISOString();
      markApiOwned(item, belongsToCurrentAutoRun(item, run));
      return 'added';
    }

    if (postError) {
      throw new Error(`${postError.message} A consulta posterior não confirmou a aquisição; a tentativa ficou registrada como ambígua e não será repetida automaticamente.`);
    }
    if (postResult?.already) {
      item.claimState = 'awaiting_confirmation';
      saveState();
      throw new Error(`A Fab indicou que “${item.title}” já poderia estar adquirido, mas a consulta não confirmou. A fila foi pausada para conferência manual.`);
    }
    if (postResult?.accepted) {
      item.claimState = 'awaiting_confirmation';
      saveState();
      throw new Error(`A Fab aceitou a solicitação de “${item.title}”, mas não confirmou a propriedade após as consultas. O item ficou pendente de reconciliação; nenhum POST será repetido automaticamente.`);
    }
    throw new Error(`Não foi possível confirmar a aquisição de “${item.title}”. A tentativa ficou registrada para reconciliação, sem repetição automática.`);
  }

  async function runAutoAcquisitionQueue() {
    if (autoAcquireInFlight) return;
    if (!location.pathname.startsWith('/search')) {
      finishAutoAcquisition('paused', 'A aquisição em lote precisa ser retomada em uma página de pesquisa da Fab.');
      return;
    }
    if (!navigator.locks || typeof navigator.locks.request !== 'function') {
      finishAutoAcquisition('paused', 'Este navegador não oferece bloqueio entre guias. Atualize o Chrome/Edge para impedir que duas guias processem o mesmo produto ao mesmo tempo.');
      return;
    }
    try {
      // Multiple Fab search tabs may restore the same saved run after reload.
      // Web Locks ensures that only one tab sends acquisition requests. Other
      // tabs wait; if the worker tab closes, the next tab can safely take over.
      await navigator.locks.request('fab-library-manager-auto-acquisition-v1', { mode: 'exclusive' }, async () => {
        if (!isAutoAcquisitionEnabled() || autoAcquireInFlight) return;
        await runAutoAcquisitionQueueWorker();
      });
    } catch (error) {
      finishAutoAcquisition('paused', `Não foi possível obter o bloqueio seguro entre guias: ${error?.message || String(error)}`);
    }
  }

  async function runAutoAcquisitionQueueWorker() {
    if (autoAcquireInFlight) return;
    const ownerRun = loadAutoRun();
    if (ownerRun?.scopeKey && ownerRun.scopeKey !== state.scopeKey) {
      state.lastMessage = 'Existe uma aquisição automática ativa em outra pesquisa da Fab. Esta guia não processará a fila para evitar misturar os catálogos.';
      saveState();
      return;
    }
    if (ownerRun && !ownerRun.scopeKey) {
      ownerRun.scopeKey = state.scopeKey;
      saveAutoRun(ownerRun);
    }
    autoAcquireInFlight = true;
    try {
      while (isAutoAcquisitionEnabled()) {
        refreshStateFromStorage();
        const run = loadAutoRun() || { mode: 'fab_api_v1', scopeKey: state.scopeKey, limit: 0, done: 0, startedAt: new Date().toISOString(), status: 'running' };
        if (run.mode !== 'fab_api_v1') {
          finishAutoAcquisition('paused', 'Formato de execução anterior não reconhecido. Inicie uma nova execução manualmente.');
          break;
        }

        const currentItem = run.currentUid
          ? state.items.find((entry) => entry.uid === run.currentUid && entry.status === 'pending')
          : null;
        const currentNeedsReconciliation = currentItem && ['submitted', 'awaiting_confirmation'].includes(currentItem.claimState);
        if (currentItem && currentItem.claimState === 'rejected') {
          finishAutoAcquisition('paused', `A última solicitação de “${currentItem.title}” foi recusada pela Fab. Revise o erro e inicie um novo lote manualmente quando estiver resolvido.`);
          break;
        }
        if (isAutoStopRequested() && !currentNeedsReconciliation) {
          finishAutoAcquisition('stopped', 'Aquisição interrompida com segurança. Nenhum novo produto foi iniciado.');
          break;
        }

        if (run.limit > 0 && run.done >= run.limit) {
          finishAutoAcquisition('complete', `Lote concluído: ${run.done} aquisições foram confirmadas nesta execução.`);
          break;
        }

        const item = currentNeedsReconciliation ? currentItem : state.items.find((entry) => entry.status === 'pending');
        if (!item) {
          finishAutoAcquisition('complete', 'Fila concluída: não restam produtos gratuitos pendentes nesta pesquisa.');
          break;
        }

        run.currentUid = item.uid;
        run.status = 'running';
        run.phase = 'starting';
        saveAutoRun(run);
        try {
          const result = await acquireOneFreeProduct(item);
          if (result === 'stopped' || isAutoStopRequested()) {
            finishAutoAcquisition('stopped', 'Aquisição interrompida com segurança. O produto atual foi reconciliado e nenhum próximo produto será iniciado.');
            break;
          }
        } catch (error) {
          const latestRun = loadAutoRun() || run;
          latestRun.status = 'paused';
          latestRun.phase = 'paused';
          latestRun.pausedAt = new Date().toISOString();
          latestRun.lastError = error?.message || String(error);
          saveAutoRun(latestRun);
          recordActivity('error', `Execução pausada: ${latestRun.lastError}`, item);
          saveState();
          finishAutoAcquisition('paused', latestRun.lastError);
          break;
        }

        if (isAutoStopRequested()) {
          finishAutoAcquisition('stopped', 'Aquisição interrompida com segurança após reconciliar o produto atual.');
          break;
        }

        const latestRun = loadAutoRun() || run;
        const reachedLimit = latestRun.limit > 0 && latestRun.done >= latestRun.limit;
        const hasPending = state.items.some((entry) => entry.status === 'pending');
        if (reachedLimit) {
          finishAutoAcquisition('complete', `Lote concluído: ${latestRun.done} aquisições foram confirmadas nesta execução.`);
          break;
        }
        if (!hasPending) {
          finishAutoAcquisition('complete', 'Fila concluída: não restam produtos gratuitos pendentes nesta pesquisa.');
          break;
        }

        const waitSeconds = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 }).format(AUTO_ADVANCE_DELAY_MS / 1000);
        updateAutoRunPhase('waiting', null, `Produto verificado. Próxima verificação em ${waitSeconds} segundos…`);
        await sleep(AUTO_ADVANCE_DELAY_MS);
      }
    } catch (error) {
      finishAutoAcquisition('paused', `Falha inesperada no gerenciador: ${error?.message || String(error)}`);
    } finally {
      autoAcquireInFlight = false;
      if (isAutoAcquisitionEnabled() && isAutoStopRequested()) {
        finishAutoAcquisition('stopped', 'Aquisição interrompida com segurança.');
      }
      render();
    }
  }

  function detectOwnedOnProductPage() {
    if (location.pathname.startsWith('/search')) return false;
    const currentPath = normalizedPath(location.href);
    const pointer = readActivePointer();
    let item = state.activeUid ? state.items.find((entry) => entry.uid === state.activeUid) : null;

    // Require an exact match with the product URL. This prevents a generic
    // library badge elsewhere on Fab from marking the wrong queue item.
    if (!item || normalizedPath(item.fabUrl) !== currentPath) {
      item = pointer && normalizedPath(pointer.fabUrl) === currentPath
        ? state.items.find((entry) => entry.uid === pointer.uid)
        : null;
    }
    if (!item || item.status !== 'pending') return false;
    if (!currentProductHasOwnedMarker(item)) return false;

    item.status = 'owned';
    item.statusSource = 'fab_ui';
    item.statusReason = 'Sinal específico de propriedade detectado no painel principal do produto da Fab.';
    item.completedAt = new Date().toISOString();
    state.known[item.uid] = 'owned';
    if (state.activeUid === item.uid) state.activeUid = null;
    clearActivePointerFor(item.uid);
    state.lastMessage = `Produto já estava na biblioteca: ${item.title}.`;
    saveState();
    scheduleContinuousAdvance();
    return true;
  }

  function detectVisibleOwned() {
    if (!location.pathname.startsWith('/search')) {
      const detected = detectOwnedOnProductPage();
      if (!detected) {
        state.lastMessage = 'Nesta página, a verificação automática procura o selo de biblioteca do produto atualmente aberto.';
        saveState();
      }
      return;
    }

    const anchors = Array.from(document.querySelectorAll('a[href]'));
    let checked = 0;
    let newlyOwned = 0;

    for (const item of state.items) {
      if (item.status !== 'pending') continue;
      const card = findCardForItem(item, anchors);
      if (!card) continue;
      checked += 1;
      if (containsCompactOwnedMarker(card)) {
        item.status = 'owned';
        item.statusSource = 'fab_ui';
        item.statusReason = 'Sinal de propriedade detectado no card individual correspondente da Fab.';
        item.completedAt = new Date().toISOString();
        state.known[item.uid] = 'owned';
        if (state.activeUid === item.uid) state.activeUid = null;
        clearActivePointerFor(item.uid);
        newlyOwned += 1;
      }
    }

    state.stats.visibleChecked = checked;
    state.lastMessage = `Verificação da página concluída: ${checked} cards correspondentes examinados; ${newlyOwned} itens identificados como já salvos. Os demais continuam pendentes, pois o status pode não estar carregado na tela.`;
    saveState();
  }

  async function scanCatalog() {
    if (scanning) return;
    if (!location.pathname.startsWith('/search')) {
      state.lastMessage = 'Abra uma pesquisa da Fab antes de iniciar.';
      saveState();
      return;
    }

    const target = Math.max(0, Math.min(5000, Number(ui.limit.value) || 0));
    if (state.endReached) {
      state.lastMessage = 'O catálogo desta pesquisa já foi percorrido. Use a fila ou altere os filtros.';
      saveState();
      return;
    }

    const sellers = scopeParams().getAll('sellers').join(', ') || 'todos';
    if (!confirm(`Analisar produtos gratuitos desta pesquisa?\n\nVendedor(es): ${sellers}\nLimite de novos itens nesta execução: ${target === 0 ? 'sem limite' : target}\n\nA consulta usa a Fab Agent API oficial, somente leitura. Nenhuma aquisição será executada.`)) return;

    scanning = true;
    stopRequested = false;
    render();
    const initial = state.items.length;

    try {
      while (!state.endReached && !stopRequested && (target === 0 || state.items.length - initial < target)) {
        const wait = Math.max(0, MIN_SEARCH_INTERVAL_MS - (Date.now() - state.lastSearchAt));
        if (wait) await sleep(wait);
        if (stopRequested) break;

        const page = await searchApi();
        state.lastSearchAt = Date.now();
        addSearchResults(page.results);
        state.pages += 1;
        state.cursor = page.cursors?.next || null;
        state.endReached = !state.cursor || page.results.length === 0;
        saveState();

        if (!state.endReached && !stopRequested && (target === 0 || state.items.length - initial < target)) {
          state.lastMessage = `Página ${state.pages} analisada. Aguardando intervalo seguro para a próxima consulta…`;
          saveState();
        }
      }

      state.lastMessage = stopRequested
        ? 'Análise interrompida. O cursor foi salvo para continuar depois.'
        : state.endReached
          ? 'Fim do catálogo desta pesquisa. A fila está pronta para revisão.'
          : `Análise pausada no limite escolhido. ${state.items.length - initial} novos produtos foram colocados na fila.`;
      saveState();
      // Match any cards already rendered by Fab after the catalog scan.
      detectVisibleOwned();
    } catch (error) {
      state.lastMessage = error.message || String(error);
      saveState();
    } finally {
      scanning = false;
      stopRequested = false;
      render();
    }
  }

  function refreshStateFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + state.scopeKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.scopeKey !== state.scopeKey || !Array.isArray(parsed.items)) return;
      const fresh = emptyState(state.scopeKey);
      state = { ...fresh, ...parsed, stats: { ...fresh.stats, ...(parsed.stats || {}) } };
      state.items = state.items.map((item) => ({
        ...item,
        status: ['pending', 'added', 'owned', 'skipped'].includes(item.status) ? item.status : 'pending'
      }));
      state.known = state.known && typeof state.known === 'object' ? state.known : {};
      state.activity = Array.isArray(state.activity) ? state.activity.slice(0, 40) : [];
      migrateUnverifiedOwnership(state);
      recalculateStatusStats(state);
    } catch { /* mantém o estado em memória se o cache estiver inválido */ }
  }

  function openNext() {
    // Recheck the current page and synchronize state before selecting the next
    // pending item. Search -> first product uses normal navigation; subsequent
    // product-to-product navigation replaces the current history entry so Back
    // returns to the original search rather than walking through every asset.
    const fromSearch = location.pathname.startsWith('/search');
    if (fromSearch) detectVisibleOwned();
    else detectOwnedOnProductPage();
    refreshStateFromStorage();

    // Do not let the user accidentally skip the active item before Fab confirms
    // that it has been acquired (or the user marks it as already owned).
    if (!fromSearch && state.activeUid) {
      const active = state.items.find((item) => item.uid === state.activeUid);
      if (active && active.status === 'pending') {
        state.lastMessage = `Finalize a aquisição ou marque “${active.title}” como já possuído antes de avançar.`;
        saveState();
        return;
      }
    }

    const next = state.items.find((item) => item.status === 'pending');
    if (!next) {
      if (isAutoAcquisitionEnabled()) finishAutoAcquisition('complete', 'Fila concluída: não restam produtos gratuitos pendentes nesta pesquisa.');
      else {
        state.lastMessage = 'Não há produtos pendentes na fila.';
        saveState();
      }
      return;
    }

    state.activeUid = next.uid;
    localStorage.setItem(ACTIVE_POINTER_KEY, JSON.stringify({
      scopeKey: state.scopeKey,
      uid: next.uid,
      fabUrl: next.fabUrl,
      openedAt: new Date().toISOString()
    }));
    next.opened += 1;
    next.lastOpenedAt = new Date().toISOString();
    state.lastMessage = `Abrindo “${next.title}” na mesma guia. Faça a aquisição no site da Fab; no modo contínuo, o próximo item será aberto após a confirmação.`;
    saveState();

    if (fromSearch) window.location.assign(next.fabUrl);
    else window.location.replace(next.fabUrl);
  }

  function authorizeRetryForActive() {
    const item = state.items.find((entry) => entry.uid === state.activeUid);
    if (!item || !['submitted', 'awaiting_confirmation'].includes(item.claimState)) {
      state.lastMessage = 'Não há uma solicitação ambígua selecionada para liberar nova tentativa.';
      saveState();
      return;
    }
    const accepted = confirm(
      `A Fab ainda não confirmou a solicitação anterior de “${item.title}”.\n\n` +
      'Antes de continuar, abra o produto e confira na sua biblioteca real se ele NÃO foi adquirido. ' +
      'Ao liberar uma nova tentativa, o gerenciador poderá enviar outro pedido de inclusão. ' +
      'Isso pode duplicar a solicitação caso a Fab tenha processado a anterior com atraso.\n\n' +
      'Você verificou a página e a biblioteca e autoriza explicitamente uma nova tentativa?'
    );
    if (!accepted) return;

    item.claimHistory = Array.isArray(item.claimHistory) ? item.claimHistory : [];
    item.claimHistory.push({
      state: item.claimState,
      attemptedAt: item.claimAttemptAt || null,
      responseAt: item.claimResponseAt || null,
      httpStatus: item.claimHttpStatus ?? null,
      reason: item.statusReason || '',
      resetAt: new Date().toISOString(),
      resetByUser: true
    });
    delete item.claimAttemptAt;
    delete item.claimAttemptSource;
    delete item.claimRunId;
    delete item.claimState;
    delete item.claimLicense;
    delete item.claimOfferId;
    delete item.claimRetryAfterAt;
    delete item.claimHttpStatus;
    delete item.claimResponseAt;
    delete item.claimConfirmedAt;
    delete item.claimRejectedAt;
    item.status = 'pending';
    item.statusSource = '';
    item.statusReason = 'Nova tentativa autorizada manualmente após conferência da biblioteca pelo usuário.';
    item.completedAt = null;
    state.known[item.uid] = 'pending';
    state.activeUid = null;
    state.lastMessage = `Nova tentativa liberada para “${item.title}”. O produto voltará à fila e será verificado novamente antes de qualquer POST.`;
    saveState();
  }

  function markActive(status) {
    const item = state.items.find((entry) => entry.uid === state.activeUid);
    if (!item) {
      state.lastMessage = 'Abra primeiro o próximo produto da fila.';
      saveState();
      return;
    }

    item.status = status;
    item.statusSource = 'manual';
    if (status === 'added') markLibraryInventoryStale();
    item.completedAt = new Date().toISOString();
    item.statusReason = status === 'added' ? 'Confirmado manualmente pelo usuário.' : 'Marcado manualmente como já possuído.';
    state.known[item.uid] = status;
    state.activeUid = null;
    clearActivePointerFor(item.uid);
    state.lastMessage = status === 'added'
      ? `Registrado como adicionado: ${item.title}`
      : `Registrado como já pertencente à biblioteca: ${item.title}`;
    recordActivity('info', state.lastMessage, item);
    saveState();
    scheduleContinuousAdvance();
  }

  function stopScan() {
    if (!scanning) return;
    stopRequested = true;
    state.lastMessage = 'Parada solicitada. A consulta atual será concluída antes de interromper.';
    saveState();
  }

  function exportReport() {
    const report = {
      application: 'FAB Library Manager',
      version: APP_VERSION,
      generatedAt: new Date().toISOString(),
      source: 'Fab Agent API catalog search; Fab authenticated add-to-library request for verified zero-price license; account ownership verified through listing states; manual confirmations are local only',
      scope: state.scopeKey,
      cursorSaved: Boolean(state.cursor),
      endReached: state.endReached,
      pagesScanned: state.pages,
      stats: state.stats,
      autoRun: loadAutoRun(),
      activity: state.activity || [],
      libraryInventory: { status: libraryInventory.status, pages: libraryInventory.pages, uniqueProducts: libraryInventory.items.length, totalRecordsSeen: libraryInventory.totalRecordsSeen, unidentifiedItems: libraryInventory.unidentifiedItems, complete: libraryInventory.complete, lastSyncAt: libraryInventory.lastSyncAt },
      items: state.items
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'fab-library-manager-relatorio.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function resetProgress() {
    if (scanning) return;
    if (!confirm('Apagar a fila e o progresso local desta pesquisa? Isso não altera sua biblioteca Fab.')) return;
    localStorage.removeItem(STORAGE_PREFIX + state.scopeKey);
    state = emptyState(scopeKey());
    render();
  }

  function readPanelPosition() {
    try {
      const value = JSON.parse(localStorage.getItem(PANEL_POSITION_KEY) || 'null');
      if (value && Number.isFinite(value.left) && Number.isFinite(value.top)) return value;
    } catch { /* ignora posição inválida */ }
    return null;
  }

  function savePanelPosition(left, top) {
    try {
      localStorage.setItem(PANEL_POSITION_KEY, JSON.stringify({ left, top }));
    } catch { /* a posição continua válida nesta sessão */ }
  }

  function clampPanelPosition(left, top) {
    const rect = host.getBoundingClientRect();
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
    const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);
    return {
      left: Math.min(Math.max(margin, left), maxLeft),
      top: Math.min(Math.max(margin, top), maxTop)
    };
  }

  function applyPanelPosition(left, top, persist = false) {
    const next = clampPanelPosition(left, top);
    host.style.left = `${next.left}px`;
    host.style.top = `${next.top}px`;
    host.style.right = 'auto';
    host.style.bottom = 'auto';
    if (persist) savePanelPosition(next.left, next.top);
  }

  function restorePanelPosition() {
    const saved = readPanelPosition();
    if (saved) {
      // Primeiro aplica a posição guardada; depois limita às dimensões atuais.
      host.style.left = `${saved.left}px`;
      host.style.top = `${saved.top}px`;
      host.style.right = 'auto';
      host.style.bottom = 'auto';
      requestAnimationFrame(() => applyPanelPosition(saved.left, saved.top, true));
    }
  }

  function enablePanelDragging(root) {
    const header = root.querySelector('.head');
    if (!header) return;

    let drag = null;
    header.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('button, input, a')) return;
      const rect = host.getBoundingClientRect();
      drag = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
        moved: false
      };
      header.classList.add('dragging');
      header.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    header.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
      if (drag.moved) applyPanelPosition(drag.left + dx, drag.top + dy, false);
    });

    const finishDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (drag.moved) {
        const rect = host.getBoundingClientRect();
        savePanelPosition(rect.left, rect.top);
      }
      drag = null;
      header.classList.remove('dragging');
      if (header.hasPointerCapture(event.pointerId)) header.releasePointerCapture(event.pointerId);
    };

    header.addEventListener('pointerup', finishDrag);
    header.addEventListener('pointercancel', finishDrag);
    window.addEventListener('resize', () => {
      const rect = host.getBoundingClientRect();
      applyPanelPosition(rect.left, rect.top, true);
    });
  }

  function createPanel() {
    host = document.createElement('div');
    host.id = 'fab-library-manager-host';
    Object.assign(host.style, { position: 'fixed', right: '18px', bottom: '18px', zIndex: '2147483647' });
    document.documentElement.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .panel { width: 380px; max-height: min(86vh, 760px); overflow: hidden; color: #f2f4f7; background: #171a20; border: 1px solid #3a414d; border-radius: 14px; box-shadow: 0 12px 42px #0009; font: 13px/1.45 Inter, Segoe UI, Arial, sans-serif; }
        .head { display:flex; align-items:center; justify-content:space-between; padding:13px 14px; background:#20252e; border-bottom:1px solid #343b46; cursor:grab; user-select:none; touch-action:none; }
        .head.dragging { cursor:grabbing; }
        .brand { font-size:14px; font-weight:700; }
        .version { color:#a7b0bd; font-size:10px; margin-top:2px; }
        .body { padding:13px; display:grid; gap:10px; max-height:calc(86vh - 55px); overflow:auto; }
        .scope,.status { color:#c9d1dc; background:#222832; border-radius:8px; padding:9px; overflow-wrap:anywhere; font-size:11px; }
        .stats { display:grid; grid-template-columns:repeat(3,1fr); gap:7px; }
        .stat { background:#222832; border-radius:8px; padding:8px; min-width:0; }
        .stat span { display:block; color:#aab4c2; font-size:10px; }
        .stat strong { display:block; margin-top:2px; font-size:19px; font-variant-numeric:tabular-nums; }
        .library-stat { grid-column:1/-1; border:1px solid #285b45; background:#1d2d28; }
        .library-stat strong { font-size:23px; }
        .library-meta { margin-top:3px; color:#b3c6bc; font-size:10px; line-height:1.35; }
        label { color:#c4ccd7; font-size:11px; display:grid; gap:4px; }
        input { width:100%; border:1px solid #46505d; border-radius:7px; padding:8px; color:#f4f6f8; background:#101319; font:inherit; }
        .buttons { display:grid; grid-template-columns:1fr 1fr; gap:7px; }
        button { border:1px solid #46505d; border-radius:8px; background:#2a313c; color:#f5f7fa; padding:9px 10px; font:600 12px Inter, Segoe UI, Arial, sans-serif; cursor:pointer; }
        button.primary { background:#176b43; border-color:#27875a; }
        button.warn { background:#583c22; border-color:#815a32; }
        button:disabled { opacity:.45; cursor:not-allowed; }
        .wide { grid-column:1/-1; }
        .queue { max-height:185px; overflow:auto; display:grid; gap:6px; }
        .activity { max-height:150px; overflow:auto; display:grid; gap:5px; }
        .activity-entry { display:grid; grid-template-columns:auto 1fr; gap:7px; align-items:start; background:#222832; border-radius:7px; padding:7px; }
        .activity-time { color:#8994a3; font-size:9px; white-space:nowrap; }
        .activity-message { color:#cbd3dd; font-size:10px; overflow-wrap:anywhere; }
        .activity-entry.success .activity-message { color:#9be0b7; }
        .activity-entry.warning .activity-message { color:#f0ca8a; }
        .activity-entry.error .activity-message { color:#ffaaa5; }
        .item { background:#222832; border-radius:8px; padding:8px; display:grid; gap:3px; }
        .item a { color:#9fd1ff; text-decoration:none; font-weight:600; }
        .meta { color:#aab4c2; font-size:10px; }
        .note { color:#9ea9b8; font-size:10px; }
        .collapsed .body { display:none; }
        .collapsed { width:250px; }
      </style>
      <section class="panel" role="region" aria-label="FAB Library Manager">
        <header class="head" title="Arraste para mover o painel"><div><div class="brand">FAB Library Manager</div><div class="version">${APP_VERSION} · catálogo gratuito · aquisição automática</div></div><button id="collapse" title="Recolher painel">−</button></header>
        <div class="body">
          <div class="scope" id="scope"></div>
          <div class="stats">
            <div class="stat"><span>Encontrados</span><strong id="found">0</strong></div>
            <div class="stat"><span>Gratuitos</span><strong id="free">0</strong></div>
            <div class="stat"><span>Na fila</span><strong id="queued">0</strong></div>
            <div class="stat"><span>Sinal detectado na Fab</span><strong id="detectedCount">0</strong></div>
            <div class="stat"><span>Confirmados por você</span><strong id="manualCount">0</strong></div>
            <div class="stat"><span>Adicionados automaticamente (fila)</span><strong id="autoAddedCount">0</strong></div>
            <div class="stat"><span>Confirmados nesta execução</span><strong id="runAddedCount">0</strong></div>
            <div class="stat"><span>Bundles ignorados</span><strong id="bundles">0</strong></div>
            <div class="stat library-stat"><span>Produtos adquiridos na biblioteca Fab</span><strong id="libraryCount">—</strong><div class="library-meta" id="libraryMeta">Ainda não sincronizada — clique para consultar seus produtos adquiridos.</div></div>
          </div>
          <div class="buttons">
            <button class="primary wide" id="librarySync">Sincronizar biblioteca real</button>
            <button class="warn wide" id="libraryStop" disabled>Parar sincronização</button>
          </div>
          <div class="note" id="pages">Páginas analisadas: 0 · Cards verificados na última leitura: 0</div>
          <label>Limite de novos produtos nesta análise (0 = sem limite)<input id="limit" type="number" min="0" max="5000" value="25"></label>
          <label>Limite de aquisições por execução (0 = todos os pendentes)<input id="autoLimit" type="number" min="0" max="5000" value="5"></label>
          <div class="buttons">
            <button class="primary" id="scan">Analisar mais produtos</button>
            <button class="warn" id="stop" disabled>Parar análise</button>
            <button class="primary" id="verify">Verificar itens visíveis</button>
            <button id="open">Abrir próximo produto</button>
            <button class="wide" id="continuous" aria-pressed="false">Ativar modo contínuo assistido</button>
            <button class="primary wide" id="autoAcquire">Iniciar aquisição automática</button>
            <button class="wide" id="diagnose">Diagnóstico de aquisição (sem adicionar)</button>
            <button id="added">Marcar como adicionado</button>
            <button id="ownedManual">Marcar como já possuído</button>
            <button class="wide warn" id="authorizeRetry" disabled>Autorizar nova tentativa (após conferência)</button>
            <button id="export">Exportar JSON</button>
            <button class="wide" id="reset">Limpar fila desta pesquisa</button>
          </div>
          <div class="note" id="autoRunMeta">Nenhuma execução automática registrada nesta pesquisa.</div>
          <div class="status" id="status">Pronto.</div>
          <div class="note"><strong>Atividade recente</strong></div>
          <div class="activity" id="activityLog"></div>
          <div class="note"><strong>Fila pendente</strong></div>
          <div class="queue" id="queue"></div>
          <div class="note">A aquisição automática atua somente em produtos com licença de preço atual igual a zero. Cada produto é verificado antes e depois da solicitação. Ao parar durante uma inclusão, a extensão conclui a reconciliação do produto atual e não inicia o próximo. Respostas ambíguas ficam marcadas e não geram POST duplicado. Não processa produtos pagos ou bundles, não aceita EULA por você e pausa em login, CAPTCHA, bloqueios ou respostas inesperadas. A rota de inclusão é interna e não documentada publicamente pela Fab; pode mudar sem aviso.</div>
        </div>
      </section>`;

    const ids = ['scope','found','free','queued','detectedCount','manualCount','autoAddedCount','runAddedCount','autoRunMeta','bundles','libraryCount','libraryMeta','librarySync','libraryStop','pages','limit','autoLimit','scan','stop','verify','open','continuous','autoAcquire','diagnose','added','ownedManual','authorizeRetry','export','reset','status','activityLog','queue','collapse'];
    ui = Object.fromEntries(ids.map((id) => [id, root.getElementById(id)]));
    ui.librarySync.addEventListener('click', syncRealLibrary);
    ui.libraryStop.addEventListener('click', stopLibrarySync);
    ui.scan.addEventListener('click', scanCatalog);
    ui.stop.addEventListener('click', stopScan);
    ui.verify.addEventListener('click', detectVisibleOwned);
    ui.open.addEventListener('click', openNext);
    ui.continuous.addEventListener('click', toggleContinuousMode);
    ui.autoAcquire.addEventListener('click', () => {
      if (isAutoAcquisitionEnabled()) stopAutoAcquisitionFromButton();
      else startAutoAcquisition();
    });
    ui.diagnose.addEventListener('click', diagnoseAutoAcquisition);
    ui.added.addEventListener('click', () => markActive('added'));
    ui.ownedManual.addEventListener('click', () => markActive('owned'));
    ui.authorizeRetry.addEventListener('click', authorizeRetryForActive);
    ui.export.addEventListener('click', exportReport);
    ui.reset.addEventListener('click', resetProgress);
    ui.collapse.addEventListener('click', () => {
      const panel = root.querySelector('.panel');
      panel.classList.toggle('collapsed');
      ui.collapse.textContent = panel.classList.contains('collapsed') ? '+' : '−';
      requestAnimationFrame(() => {
        const rect = host.getBoundingClientRect();
        applyPanelPosition(rect.left, rect.top, true);
      });
    });
    enablePanelDragging(root);
    restorePanelPosition();
    render();
  }

  function render() {
    if (!ui) return;
    const requiredUi = [
      'scope','found','free','queued','detectedCount','manualCount','autoAddedCount','runAddedCount','autoRunMeta',
      'bundles','libraryCount','libraryMeta','librarySync','libraryStop','pages',
      'limit','autoLimit','scan','stop','verify','open','continuous','autoAcquire','diagnose',
      'added','ownedManual','authorizeRetry','export','reset','status','activityLog','queue','collapse'
    ];
    const missingUi = requiredUi.filter((key) => !ui[key]);
    if (missingUi.length) {
      const message = `Erro interno do painel: elementos ausentes (${missingUi.join(', ')}). Reinstale a extensão.`;
      if (ui.status) ui.status.textContent = message;
      console.error('[FAB Library Manager]', message);
      return;
    }
    const params = new URLSearchParams(state.scopeKey);
    const sellers = params.getAll('sellers');
    ui.scope.textContent = sellers.length
      ? `Pesquisa filtrada por vendedor: ${sellers.join(', ')} · somente gratuitos`
      : 'Pesquisa atual · somente gratuitos';
    ui.found.textContent = String(state.stats.found || 0);
    ui.free.textContent = String(state.stats.free || 0);
    ui.queued.textContent = String(state.stats.queued || 0);
    ui.detectedCount.textContent = String(state.stats.detectedOnFab || 0);
    ui.manualCount.textContent = String(state.stats.manualConfirmed || 0);
    ui.autoAddedCount.textContent = String(state.items.filter((item) => item.status === 'added' && item.statusSource === 'fab_api_auto').length);
    const activeRun = loadAutoRun();
    ui.runAddedCount.textContent = String(activeRun?.done || 0);
    const runStatus = activeRun?.status ? activeRun.status : 'não iniciada';
    const runPhase = activeRun?.phase && activeRun.phase !== 'idle' ? ` · etapa: ${activeRun.phase}` : '';
    ui.autoRunMeta.textContent = activeRun ? `Execução: ${runStatus} · ${activeRun.done || 0}${activeRun.limit ? `/${activeRun.limit}` : ''} confirmados${runPhase}${activeRun.lastError ? ` · último erro: ${activeRun.lastError}` : ''}` : 'Nenhuma execução automática registrada nesta pesquisa.';
    ui.bundles.textContent = String(state.stats.skippedBundles || 0);
    ui.libraryCount.textContent = libraryInventory.status === 'not_started' ? '—' : libraryInventory.items.length.toLocaleString();
    ui.libraryMeta.textContent = formatLibrarySyncMeta();
    ui.librarySync.disabled = librarySyncing || autoAcquireInFlight;
    ui.librarySync.textContent = librarySyncing ? 'Sincronizando biblioteca…' : (libraryInventory.status === 'paused' && libraryInventory.nextUrl ? 'Continuar sincronização' : 'Sincronizar biblioteca real');
    ui.libraryStop.disabled = !librarySyncing;
    ui.pages.textContent = `Páginas analisadas: ${state.pages || 0} · Cards correspondentes verificados na última leitura: ${state.stats.visibleChecked || 0}`;
    ui.status.textContent = state.lastMessage;
    ui.scan.disabled = scanning || autoAcquireInFlight || state.endReached || !location.pathname.startsWith('/search');
    ui.stop.disabled = !scanning;
    ui.verify.disabled = !location.pathname.startsWith('/search') || scanning;
    ui.open.disabled = !state.items.some((item) => item.status === 'pending');
    const continuous = isContinuousModeEnabled();
    ui.continuous.textContent = continuous ? 'Desativar modo contínuo assistido' : 'Ativar modo contínuo assistido';
    ui.continuous.classList.toggle('primary', continuous);
    ui.continuous.setAttribute('aria-pressed', String(continuous));
    const autoAcquireEnabled = isAutoAcquisitionEnabled();
    ui.autoAcquire.textContent = autoAcquireEnabled ? (isAutoStopRequested() ? 'Parada solicitada…' : 'Parar aquisição automática') : 'Iniciar aquisição automática';
    ui.autoAcquire.classList.toggle('warn', autoAcquireEnabled);
    ui.autoAcquire.disabled = (autoAcquireEnabled && isAutoStopRequested()) || (!autoAcquireEnabled && (!location.pathname.startsWith('/search') || !state.items.some((item) => item.status === 'pending')));
    ui.diagnose.disabled = diagnosticInFlight || autoAcquireInFlight || scanning || librarySyncing || !location.pathname.startsWith('/search') || !state.items.some((item) => item.status === 'pending');
    ui.added.disabled = !state.activeUid;
    ui.ownedManual.disabled = !state.activeUid;
    const activeQueueItem = state.items.find((item) => item.uid === state.activeUid);
    ui.authorizeRetry.disabled = !activeQueueItem || !['submitted', 'awaiting_confirmation'].includes(activeQueueItem.claimState);

    ui.activityLog.replaceChildren();
    const activity = Array.isArray(state.activity) ? state.activity.slice(0, 8) : [];
    for (const entry of activity) {
      const row = document.createElement('div');
      row.className = `activity-entry ${entry.level || 'info'}`;
      const time = document.createElement('span');
      time.className = 'activity-time';
      const date = new Date(entry.at || Date.now());
      time.textContent = Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString();
      const message = document.createElement('span');
      message.className = 'activity-message';
      message.textContent = entry.title ? `${entry.title}: ${entry.message}` : String(entry.message || '');
      row.append(time, message);
      ui.activityLog.appendChild(row);
    }
    if (!activity.length) {
      const emptyActivity = document.createElement('div');
      emptyActivity.className = 'note';
      emptyActivity.textContent = 'Nenhuma atividade registrada ainda.';
      ui.activityLog.appendChild(emptyActivity);
    }

    ui.queue.replaceChildren();
    const pending = state.items.filter((item) => item.status === 'pending').slice(0, 8);
    for (const item of pending) {
      const card = document.createElement('div');
      card.className = 'item';
      const link = document.createElement('a');
      link.href = item.fabUrl;
      link.textContent = item.title;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = `${item.seller} · ${item.listingType}${item.isMature ? ' · conteúdo 18+' : ''}`;
      card.append(link, meta);
      ui.queue.appendChild(card);
    }
    if (!pending.length) {
      const empty = document.createElement('div');
      empty.className = 'note';
      empty.textContent = 'Nenhum produto pendente na fila.';
      ui.queue.appendChild(empty);
    }
  }

  function mergeExternalQueueUpdate() {
    refreshStateFromStorage();
    render();
  }

  // The search tab and product tab share localStorage. When the product tab
  // detects ownership, the original search tab receives this event and updates
  // its queue immediately (including when the user returns to it).
  window.addEventListener('storage', (event) => {
    if (event.key === AUTO_STOP_REQUESTED_KEY) autoStopRequested = event.newValue === 'true';
    if (event.key === STORAGE_PREFIX + state.scopeKey || event.key === ACTIVE_POINTER_KEY || event.key === AUTO_STOP_REQUESTED_KEY || event.key === AUTO_RUN_KEY) {
      mergeExternalQueueUpdate();
    }
  });

  window.addEventListener('pageshow', () => {
    mergeExternalQueueUpdate();
    if (location.pathname.startsWith('/search')) detectVisibleOwned();
    else detectOwnedOnProductPage();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    mergeExternalQueueUpdate();
    if (location.pathname.startsWith('/search')) detectVisibleOwned();
    else detectOwnedOnProductPage();
  });


  window.addEventListener('error', (event) => {
    const detail = event?.error?.message || event?.message || 'erro JavaScript não identificado';
    console.error('[FAB Library Manager] Erro de execução:', event?.error || detail);
    if (ui?.status) ui.status.textContent = `Erro de execução: ${detail}`;
  });
  window.addEventListener('unhandledrejection', (event) => {
    const detail = event?.reason?.message || String(event?.reason || 'falha assíncrona não identificada');
    console.error('[FAB Library Manager] Falha assíncrona:', event?.reason || detail);
    if (ui?.status) ui.status.textContent = `Falha assíncrona: ${detail}`;
  });

  createPanel();

  // Product pages can render their ownership badge asynchronously. Watch for
  // DOM changes, but only update a queue item when its URL matches exactly.
  if (!location.pathname.startsWith('/search') && document.documentElement) {
    let checkScheduled = false;
    const observer = new MutationObserver(() => {
      if (checkScheduled) return;
      checkScheduled = true;
      window.setTimeout(() => {
        checkScheduled = false;
        detectOwnedOnProductPage();
      }, 500);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  // Initial ownership check, then resume an interrupted API-driven run only on
  // its search page. A manual product detail page never starts a batch by itself.
  setTimeout(() => {
    if (location.pathname.startsWith('/search')) {
      detectVisibleOwned();
      if (isAutoAcquisitionEnabled()) {
        const run = loadAutoRun();
        if (run?.mode === 'fab_api_v1' && run.status === 'running') void runAutoAcquisitionQueue();
        else finishAutoAcquisition('paused', 'A execução anterior não pode ser retomada automaticamente nesta versão. Clique em Iniciar aquisição automática para autorizar uma nova execução.');
      }
    } else {
      detectOwnedOnProductPage();
      // Do not clear the shared run flag from a product-detail tab. If the
      // search tab is still working, it owns reconciliation; if it was
      // navigated away, returning to the search page resumes safely.
      if (isAutoAcquisitionEnabled()) {
        state.lastMessage = 'Existe uma execução automática associada à pesquisa da Fab. Retorne à guia de pesquisa para acompanhar ou solicitar a parada segura.';
        saveState();
      }
    }
  }, 900);
})();
