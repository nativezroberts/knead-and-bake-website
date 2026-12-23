/**
 * Admin Page - login, Command Center (Today + Pickups), skip date management, announcement
 * management, news post management, product inventory, and weekly preorder summaries.
 */

import { renderMarkdown } from './markdown.js';
import { buildConfirmationText, buildSmsHref, getFirstName } from './text-confirmation.js';
import { createCommandCenter } from './command-center.js';
import { createTrafficView } from './traffic.js';
import { createBakeListView } from './bake-list.js';
import { createSalesView } from './sales.js';

const API_BASE = window.__API_BASE || '';
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_SUMMARY_EMAIL = 'allyson.m.roberts@gmail.com';

let authToken = null;
let editingAnnouncementId = null;
let editingNewsPostId = null;
let announcementsCache = [];
let newsPostsCache = [];
let inventoryCache = [];
let preordersReady = false;
let preorderSummaryCache = null;

// -- Tabs --
const TAB_KEYS = ['today', 'pickups', 'bake', 'sales', 'traffic', 'skipDates', 'announcements', 'news', 'inventory', 'preorders', 'specialMarkets'];
const TAB_STORAGE_KEY = 'admin_active_tab';
// Command Center tabs reload on every visit so market-day numbers stay current.
const LIVE_TABS = new Set(['today', 'pickups', 'bake', 'sales', 'traffic']);
// The Command Center button in the main row opens these, shown as a second row of tabs.
const CC_KEYS = ['today', 'pickups', 'bake', 'sales', 'traffic'];
const CC_STORAGE_KEY = 'admin_cc_tab';
const loadedTabs = new Set();
let isDirty = false;

function markDirty() { isDirty = true; }
function clearDirty() { isDirty = false; }

function confirmIfDirty() {
  if (!isDirty) return true;
  return confirm('You have unsaved changes. Switch tabs anyway?');
}

function getInitialTab() {
  const params = new URLSearchParams(window.location.search);
  const urlTab = params.get('tab');
  if (urlTab && TAB_KEYS.includes(urlTab)) return urlTab;
  const stored = localStorage.getItem(TAB_STORAGE_KEY);
  if (stored && TAB_KEYS.includes(stored)) return stored;
  return TAB_KEYS[0];
}

function activateTab(key, pushState = true) {
  if (!TAB_KEYS.includes(key)) return;
  if (!confirmIfDirty()) {
    // Revert select to whichever tab is still active
    const mobileNav = document.getElementById('admin-mobile-nav');
    if (mobileNav) {
      const currentKey = TAB_KEYS.find(k => $(`tab-${k}`)?.getAttribute('aria-selected') === 'true');
      if (currentKey) mobileNav.value = currentKey;
    }
    return;
  }
  clearDirty();

  TAB_KEYS.forEach(k => {
    const tab = $(`tab-${k}`);
    const panel = $(`panel-${k}`);
    const selected = k === key;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    panel.classList.toggle('hidden', !selected);
  });

  const inCommandCenter = CC_KEYS.includes(key);
  const ccTab = $('tab-commandCenter');
  if (ccTab) {
    ccTab.setAttribute('aria-selected', String(inCommandCenter));
    ccTab.tabIndex = inCommandCenter ? 0 : -1;
  }
  $('cc-subnav')?.classList.toggle('hidden', !inCommandCenter);
  if (inCommandCenter) {
    try { localStorage.setItem(CC_STORAGE_KEY, key); } catch { /* fine */ }
  }

  // Sync mobile select
  const mobileNav = document.getElementById('admin-mobile-nav');
  if (mobileNav) mobileNav.value = key;

  if (pushState) {
    const url = new URL(window.location);
    url.searchParams.set('tab', key);
    history.replaceState(null, '', url);
  }
  localStorage.setItem(TAB_STORAGE_KEY, key);

  if (!loadedTabs.has(key) || LIVE_TABS.has(key)) {
    loadedTabs.add(key);
    loadTabData(key);
  }
}

function loadTabData(key) {
  switch (key) {
    case 'today': commandCenter.loadToday(); break;
    case 'pickups': commandCenter.loadPickups(); break;
    case 'bake': bakeListView.load(); break;
    case 'sales': salesView.load(); break;
    case 'traffic': trafficView.load(); break;
    case 'skipDates': loadSkipDates(); break;
    case 'announcements': loadAnnouncements(); break;
    case 'news': loadNewsPosts(); break;
    case 'inventory': loadInventory(); break;
    case 'preorders': loadPreorderSummary(); break;
    case 'specialMarkets': loadSpecialMarkets(); break;
  }
}

// The key a tab button opens: Command Center opens its last-used sub-tab.
function keyForTab(tab) {
  const key = tab.id.replace('tab-', '');
  if (key !== 'commandCenter') return key;
  let last = null;
  try { last = localStorage.getItem(CC_STORAGE_KEY); } catch { /* fine */ }
  return CC_KEYS.includes(last) ? last : CC_KEYS[0];
}

function initTabs() {
  const tablists = document.querySelectorAll('.admin-tabs[role="tablist"]');
  if (!tablists.length) return;

  tablists.forEach((tablist) => {
    tablist.addEventListener('click', (e) => {
      const tab = e.target.closest('[role="tab"]');
      if (!tab) return;
      activateTab(keyForTab(tab));
      tab.focus();
    });

    // Arrow keys move within this row of tabs
    tablist.addEventListener('keydown', (e) => {
      const tab = e.target.closest('[role="tab"]');
      if (!tab) return;
      const tabs = [...tablist.querySelectorAll('[role="tab"]')];
      const idx = tabs.indexOf(tab);
      let newIdx = idx;

      if (e.key === 'ArrowRight') newIdx = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') newIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') newIdx = 0;
      else if (e.key === 'End') newIdx = tabs.length - 1;
      else return;

      e.preventDefault();
      tabs[newIdx].focus();
    });

    // Enter/Space activate focused tab
    tablist.addEventListener('keyup', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        const tab = e.target.closest('[role="tab"]');
        if (!tab) return;
        e.preventDefault();
        activateTab(keyForTab(tab));
      }
    });
  });

  // Mobile select nav
  const mobileNav = document.getElementById('admin-mobile-nav');
  if (mobileNav) {
    mobileNav.addEventListener('change', (e) => { activateTab(e.target.value); });
  }

  // Dirty guard on page unload
  window.addEventListener('beforeunload', (e) => {
    if (isDirty) { e.preventDefault(); }
  });
}

const commandCenter = createCommandCenter({
  authFetch,
  apiBase: API_BASE,
  showToast,
  openTab: (key) => activateTab(key),
  // A pickup or text saved from the Command Center makes the Preorders tab stale.
  onOrdersChanged: () => loadedTabs.delete('preorders'),
});
const trafficView = createTrafficView({ authFetch, apiBase: API_BASE });
const bakeListView = createBakeListView({ authFetch, apiBase: API_BASE });
const salesView = createSalesView({ authFetch, apiBase: API_BASE });

// -- Toast --
function showToast(msg, type = 'success', duration = 2500) {
  let el = document.getElementById('admin-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'admin-toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.className = `toast toast--${type}`;
  requestAnimationFrame(() => { el.classList.add('is-visible'); });
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.classList.remove('is-visible'); }, duration);
}

// -- Low-stock badge --
function updateInventoryBadge() {
  const tab = $('tab-inventory');
  if (!tab) return;
  let badge = tab.querySelector('.tab-badge');
  const lowCount = inventoryCache.filter(p => p.available && !p.archived && p.currentQty <= 3).length;
  if (lowCount > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'tab-badge';
      badge.setAttribute('aria-label', 'low stock items');
      tab.appendChild(badge);
    }
    badge.textContent = lowCount;
  } else if (badge) {
    badge.remove();
  }
}

// -- Auth --
async function login(password) {
  const res = await fetch(`${API_BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.message || 'Login failed');

  authToken = data.token;
  return data;
}

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${authToken}`,
  };
}

async function authFetch(url, options = {}) {
  options.headers = { ...authHeaders(), ...options.headers };
  const MAX_RETRIES = 3;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const res = await fetch(url, options);

    if (res.status === 401 || res.status === 403) {
      authToken = null;
      showLogin();
      throw new Error('Session expired. Please log in again.');
    }

    // Retry on transient server errors, except on the last attempt
    if (res.status >= 500 && attempt < MAX_RETRIES - 1) {
      await new Promise(r => setTimeout(r, (2 ** attempt) * 100)); // 100ms, 200ms
      continue;
    }

    return res;
  }
}

// -- DOM Helpers --
function $(id) { return document.getElementById(id); }

function showLogin() {
  $('login-section').classList.remove('hidden');
  $('admin-content').classList.add('hidden');
  $('login-error').classList.add('hidden');
}

function showAdmin() {
  $('login-section').classList.add('hidden');
  $('admin-content').classList.remove('hidden');
  resetAnnouncementForm();
  resetNewsPostForm();
  const initial = getInitialTab();
  activateTab(initial, true);
}

function showError(el, msg) {
  el.textContent = msg;
  el.classList.remove('hidden');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setUploadStatus(statusElId, msg, isError = false) {
  const el = $(statusElId);
  if (!el) return;
  el.textContent = msg || '';
  el.style.color = isError ? 'var(--color-error)' : 'var(--text-secondary)';
}

function updatePreview(textareaId, previewId) {
  const contentEl = $(textareaId);
  const previewEl = $(previewId);
  if (!contentEl || !previewEl) return;
  previewEl.innerHTML = renderMarkdown(contentEl.value || '');
}

function updateNewsPreview() {
  updatePreview('news-post-content', 'news-post-preview');
}

function updateAnnouncementPreview() {
  updatePreview('announcement-content', 'announcement-preview');
}

function insertAtCursor(textarea, text, onUpdate) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.setRangeText(text, start, end, 'end');
  textarea.focus();
  if (onUpdate) onUpdate();
}

function wrapSelection(textarea, before, after, placeholder, onUpdate) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const selected = textarea.value.slice(start, end);
  const inner = selected || placeholder;
  const replacement = `${before}${inner}${after}`;
  textarea.setRangeText(replacement, start, end, 'end');

  if (!selected) {
    const cursorStart = start + before.length;
    const cursorEnd = cursorStart + inner.length;
    textarea.setSelectionRange(cursorStart, cursorEnd);
  }

  textarea.focus();
  if (onUpdate) onUpdate();
}

function prefixSelectedLines(textarea, prefixFn, onUpdate) {
  const value = textarea.value;
  const selectionStart = textarea.selectionStart ?? 0;
  const selectionEnd = textarea.selectionEnd ?? value.length;
  const blockStart = value.lastIndexOf('\n', Math.max(0, selectionStart - 1)) + 1;
  const blockEndIdx = value.indexOf('\n', selectionEnd);
  const blockEnd = blockEndIdx === -1 ? value.length : blockEndIdx;
  const block = value.slice(blockStart, blockEnd);

  const prefixed = block
    .split('\n')
    .map((line, idx) => {
      if (!line.trim()) return line;
      return prefixFn(line, idx);
    })
    .join('\n');

  textarea.setRangeText(prefixed, blockStart, blockEnd, 'select');
  textarea.focus();
  if (onUpdate) onUpdate();
}

function getSafeAltFromFileName(fileName) {
  return fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || 'News image';
}

function resetAnnouncementForm() {
  editingAnnouncementId = null;
  $('announcement-form-title').textContent = 'New Announcement';
  $('announcement-submit-btn').textContent = 'Add';
  $('announcement-cancel-edit-btn').classList.add('hidden');
  $('announcement-error').classList.add('hidden');
  $('announcement-title').value = '';
  $('announcement-excerpt').value = '';
  $('announcement-content').value = '';
  $('announcement-message').value = '';
  $('announcement-start').value = '';
  $('announcement-end').value = '';
  $('announcement-level').value = 'info';
  const imageInput = $('announcement-image-file');
  if (imageInput) imageInput.value = '';
  setUploadStatus('announcement-upload-status', '');
  updateAnnouncementPreview();
}

function startAnnouncementEdit(announcement) {
  editingAnnouncementId = announcement.id;
  $('announcement-form-title').textContent = 'Edit Announcement';
  $('announcement-submit-btn').textContent = 'Save Changes';
  $('announcement-cancel-edit-btn').classList.remove('hidden');
  $('announcement-error').classList.add('hidden');
  $('announcement-title').value = announcement.title || '';
  $('announcement-excerpt').value = announcement.excerpt || '';
  $('announcement-content').value = announcement.content || '';
  $('announcement-message').value = announcement.message || '';
  $('announcement-start').value = announcement.startDate || '';
  $('announcement-end').value = announcement.endDate || '';
  $('announcement-level').value = announcement.level === 'warning' ? 'warning' : 'info';
  const imageInput = $('announcement-image-file');
  if (imageInput) imageInput.value = '';
  setUploadStatus('announcement-upload-status', '');
  updateAnnouncementPreview();
}

function resetNewsPostForm() {
  editingNewsPostId = null;
  $('news-post-form-title').textContent = 'New Post';
  $('news-post-submit-btn').textContent = 'Add';
  $('news-post-cancel-edit-btn').classList.add('hidden');
  $('news-post-error').classList.add('hidden');
  $('news-post-title').value = '';
  $('news-post-subtitle').value = '';
  $('news-post-excerpt').value = '';
  $('news-post-content').value = '';
  $('news-post-start').value = '';
  $('news-post-end').value = '';
  const imageInput = $('news-post-image-file');
  if (imageInput) imageInput.value = '';
  setUploadStatus('news-post-upload-status', '');
  updateNewsPreview();
}

function startNewsPostEdit(post) {
  editingNewsPostId = post.id;
  $('news-post-form-title').textContent = 'Edit Post';
  $('news-post-submit-btn').textContent = 'Save Changes';
  $('news-post-cancel-edit-btn').classList.remove('hidden');
  $('news-post-error').classList.add('hidden');
  $('news-post-title').value = post.title || '';
  $('news-post-subtitle').value = post.subtitle || '';
  $('news-post-excerpt').value = post.excerpt || '';
  $('news-post-content').value = post.content || '';
  $('news-post-start').value = post.startDate || '';
  $('news-post-end').value = post.endDate || '';
  const imageInput = $('news-post-image-file');
  if (imageInput) imageInput.value = '';
  setUploadStatus('news-post-upload-status', '');
  updateNewsPreview();
}

// -- Skip Dates --
async function loadSkipDates() {
  const container = $('skip-dates-list');
  container.innerHTML = '<p style="color:var(--text-secondary)">Loading...</p>';

  try {
    const res = await authFetch(`${API_BASE}/api/admin/skip-dates`);
    const data = await res.json();
    const skipDates = data.skipDates || [];

    if (skipDates.length === 0) {
      container.innerHTML = '<p style="color:var(--text-secondary)">No skip dates configured.</p>';
      return;
    }

    container.innerHTML = `
      <table class="admin-table">
        <thead><tr><th>Date</th><th>Reason</th><th></th></tr></thead>
        <tbody>
          ${skipDates.map(s => `
            <tr>
              <td>${s.date}</td>
              <td>${s.reason || '-'}</td>
              <td><button class="btn btn--sm btn--outline" onclick="deleteSkipDate('${s.date}')">Delete</button></td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } catch (e) {
    container.innerHTML = `<p class="form-error">${e.message}</p>`;
  }
}

async function addSkipDate(e) {
  e.preventDefault();
  const dateInput = $('skip-date-input');
  const reasonInput = $('skip-reason-input');
  const errorEl = $('skip-date-error');
  errorEl.classList.add('hidden');

  const date = dateInput.value;
  const reason = reasonInput.value.trim();

  if (!date) {
    showError(errorEl, 'Please select a date.');
    return;
  }

  // Validate it is a Saturday
  const d = new Date(date + 'T12:00:00');
  if (d.getDay() !== 6) {
    showError(errorEl, 'Date must be a Saturday.');
    return;
  }

  try {
    const res = await authFetch(`${API_BASE}/api/admin/skip-dates`, {
      method: 'POST',
      body: JSON.stringify({ date, reason }),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || 'Failed to add skip date.');
    }

    dateInput.value = '';
    reasonInput.value = '';
    clearDirty();
    showToast('Skip date added');
    loadSkipDates();
  } catch (e) {
    showError(errorEl, e.message);
  }
}

window.deleteSkipDate = async function(date) {
  if (!confirm(`Remove skip date ${date}?`)) return;

  try {
    await authFetch(`${API_BASE}/api/admin/skip-dates/${encodeURIComponent(date)}`, {
      method: 'DELETE',
    });
    loadSkipDates();
  } catch (e) {
    alert('Failed to delete: ' + e.message);
  }
};

// -- Announcements --
async function loadAnnouncements() {
  const container = $('announcements-list');
  container.innerHTML = '<p style="color:var(--text-secondary)">Loading...</p>';

  try {
    const res = await authFetch(`${API_BASE}/api/admin/announcements`);
    const data = await res.json();
    const announcements = data.announcements || [];
    announcementsCache = announcements;

    if (editingAnnouncementId && !announcements.some(a => a.id === editingAnnouncementId)) {
      resetAnnouncementForm();
    }

    if (announcements.length === 0) {
      container.innerHTML = '<p style="color:var(--text-secondary)">No announcements.</p>';
      resetAnnouncementForm();
      return;
    }

    container.innerHTML = `
      <table class="admin-table">
        <thead><tr><th>Title</th><th>Message</th><th>Dates</th><th>Level</th><th>Active</th><th></th></tr></thead>
        <tbody>
          ${announcements.map(a => `
            <tr>
              <td>${a.title || '-'}</td>
              <td>${a.message}</td>
              <td>${a.startDate} to ${a.endDate}</td>
              <td>${a.level}</td>
              <td>${a.active ? 'Yes' : 'No'}</td>
              <td>
                <button class="btn btn--sm btn--outline" onclick="editAnnouncement('${a.id}')">Edit</button>
                <button class="btn btn--sm btn--outline" onclick="toggleAnnouncement('${a.id}', ${!a.active})">${a.active ? 'Deactivate' : 'Activate'}</button>
                <button class="btn btn--sm btn--outline" onclick="deleteAnnouncement('${a.id}')">Delete</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } catch (e) {
    container.innerHTML = `<p class="form-error">${e.message}</p>`;
  }
}

async function addAnnouncement(e) {
  e.preventDefault();
  const errorEl = $('announcement-error');
  errorEl.classList.add('hidden');

  const title = $('announcement-title').value.trim();
  const excerpt = $('announcement-excerpt').value.trim();
  const content = $('announcement-content').value.trim();
  const message = $('announcement-message').value.trim();
  const startDate = $('announcement-start').value;
  const endDate = $('announcement-end').value;
  const level = $('announcement-level').value;

  if (!title || !message || !startDate || !endDate) {
    showError(errorEl, 'Title, banner message, and dates are required.');
    return;
  }

  if (startDate > endDate) {
    showError(errorEl, 'Start date must be before end date.');
    return;
  }

  try {
    const isEditing = !!editingAnnouncementId;
    const url = isEditing
      ? `${API_BASE}/api/admin/announcements/${encodeURIComponent(editingAnnouncementId)}`
      : `${API_BASE}/api/admin/announcements`;
    const method = isEditing ? 'PUT' : 'POST';
    const payload = { title, excerpt, content, message, startDate, endDate, level };
    if (!isEditing) payload.active = true;

    const res = await authFetch(url, {
      method,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || (isEditing ? 'Failed to update announcement.' : 'Failed to create announcement.'));
    }

    clearDirty();
    showToast(isEditing ? 'Announcement updated' : 'Announcement added');
    resetAnnouncementForm();
    loadAnnouncements();
  } catch (e) {
    showError(errorEl, e.message);
  }
}

window.editAnnouncement = function(id) {
  const announcement = announcementsCache.find(a => a.id === id);
  if (!announcement) {
    alert('Announcement not found.');
    return;
  }
  startAnnouncementEdit(announcement);
};

window.cancelAnnouncementEdit = function() {
  resetAnnouncementForm();
};

window.toggleAnnouncement = async function(id, active) {
  try {
    await authFetch(`${API_BASE}/api/admin/announcements/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ active }),
    });
    loadAnnouncements();
  } catch (e) {
    alert('Failed to update: ' + e.message);
  }
};

window.deleteAnnouncement = async function(id) {
  if (!confirm('Delete this announcement?')) return;

  try {
    await authFetch(`${API_BASE}/api/admin/announcements/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (editingAnnouncementId === id) {
      resetAnnouncementForm();
    }
    loadAnnouncements();
  } catch (e) {
    alert('Failed to delete: ' + e.message);
  }
};

// -- News Posts --
async function loadNewsPosts() {
  const container = $('news-posts-list');
  container.innerHTML = '<p style="color:var(--text-secondary)">Loading...</p>';

  try {
    const res = await authFetch(`${API_BASE}/api/admin/news`);
    const data = await res.json();
    const posts = data.posts || [];
    newsPostsCache = posts;

    if (editingNewsPostId && !posts.some(p => p.id === editingNewsPostId)) {
      resetNewsPostForm();
    }

    if (posts.length === 0) {
      container.innerHTML = '<p style="color:var(--text-secondary)">No news posts.</p>';
      resetNewsPostForm();
      return;
    }

    container.innerHTML = `
      <table class="admin-table">
        <thead><tr><th>Title</th><th>Start</th><th>End</th><th>Active</th><th></th></tr></thead>
        <tbody>
          ${posts.map(p => `
            <tr>
              <td>${p.title || '-'}</td>
              <td>${p.startDate}</td>
              <td>${p.endDate || 'Indefinite'}</td>
              <td>${p.active ? 'Yes' : 'No'}</td>
              <td>
                <button class="btn btn--sm btn--outline" onclick="editNewsPost('${p.id}')">Edit</button>
                <button class="btn btn--sm btn--outline" onclick="toggleNewsPost('${p.id}', ${!p.active})">${p.active ? 'Deactivate' : 'Activate'}</button>
                <button class="btn btn--sm btn--outline" onclick="deleteNewsPost('${p.id}')">Delete</button>
              </td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
  } catch (e) {
    container.innerHTML = `<p class="form-error">${e.message}</p>`;
  }
}

async function addNewsPost(e) {
  e.preventDefault();
  const errorEl = $('news-post-error');
  errorEl.classList.add('hidden');

  const title = $('news-post-title').value.trim();
  const subtitle = $('news-post-subtitle').value.trim();
  const excerpt = $('news-post-excerpt').value.trim();
  const content = $('news-post-content').value.trim();
  const startDate = $('news-post-start').value;
  const endDate = $('news-post-end').value;

  if (!title || !excerpt || !content || !startDate) {
    showError(errorEl, 'Title, excerpt, content, and start date are required.');
    return;
  }

  if (endDate && startDate > endDate) {
    showError(errorEl, 'Start date must be before end date.');
    return;
  }

  try {
    const isEditing = !!editingNewsPostId;
    const payload = { title, subtitle, excerpt, content, startDate };
    if (isEditing) {
      payload.endDate = endDate || null;
    } else {
      payload.active = true;
      if (endDate) payload.endDate = endDate;
    }

    const res = await authFetch(
      isEditing
        ? `${API_BASE}/api/admin/news/${encodeURIComponent(editingNewsPostId)}`
        : `${API_BASE}/api/admin/news`,
      {
        method: isEditing ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
      },
    );

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || (isEditing ? 'Failed to update news post.' : 'Failed to create news post.'));
    }

    clearDirty();
    showToast(isEditing ? 'Post updated' : 'Post added');
    resetNewsPostForm();
    loadNewsPosts();
  } catch (e) {
    showError(errorEl, e.message);
  }
}

window.editNewsPost = function(id) {
  const post = newsPostsCache.find(p => p.id === id);
  if (!post) {
    alert('News post not found.');
    return;
  }
  startNewsPostEdit(post);
};

window.cancelNewsPostEdit = function() {
  resetNewsPostForm();
};

window.toggleNewsPost = async function(id, active) {
  try {
    await authFetch(`${API_BASE}/api/admin/news/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify({ active }),
    });
    loadNewsPosts();
  } catch (e) {
    alert('Failed to update: ' + e.message);
  }
};

window.deleteNewsPost = async function(id) {
  if (!confirm('Delete this news post?')) return;

  try {
    await authFetch(`${API_BASE}/api/admin/news/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (editingNewsPostId === id) {
      resetNewsPostForm();
    }
    loadNewsPosts();
  } catch (e) {
    alert('Failed to delete: ' + e.message);
  }
};

async function uploadImage(file, textareaId, onUpdate) {
  const contentEl = $(textareaId);
  if (!contentEl) return;

  if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
    throw new Error('Please upload PNG, JPG, WEBP, or GIF images only.');
  }

  if (file.size > MAX_IMAGE_SIZE_BYTES) {
    throw new Error('Image is too large. Maximum file size is 5 MB.');
  }

  const prepareRes = await authFetch(`${API_BASE}/api/admin/news/upload-url`, {
    method: 'POST',
    body: JSON.stringify({
      fileName: file.name,
      contentType: file.type,
      size: file.size,
    }),
  });

  const prepareData = await prepareRes.json();
  if (!prepareRes.ok) {
    throw new Error(prepareData.message || 'Failed to prepare image upload.');
  }

  const putRes = await fetch(prepareData.uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': file.type,
    },
    body: file,
  });

  if (!putRes.ok) {
    throw new Error('Image upload failed. Please try again.');
  }

  const altText = getSafeAltFromFileName(file.name);
  const markdown = `\n\n![${altText}](${prepareData.publicUrl})\n\n`;
  insertAtCursor(contentEl, markdown, onUpdate);
}

function handleMarkdownAction(action, textareaId, onUpdate) {
  const textarea = $(textareaId);
  if (!textarea) return;

  if (action === 'bold') {
    wrapSelection(textarea, '**', '**', 'bold text', onUpdate);
    return;
  }

  if (action === 'italic') {
    wrapSelection(textarea, '*', '*', 'italic text', onUpdate);
    return;
  }

  if (action === 'heading') {
    prefixSelectedLines(textarea, (line) => {
      if (line.startsWith('## ')) return line;
      return `## ${line}`;
    }, onUpdate);
    return;
  }

  if (action === 'ul') {
    prefixSelectedLines(textarea, (line) => {
      if (line.startsWith('- ')) return line;
      return `- ${line}`;
    }, onUpdate);
    return;
  }

  if (action === 'ol') {
    prefixSelectedLines(textarea, (line, idx) => {
      const clean = line.replace(/^\d+\.\s+/, '');
      return `${idx + 1}. ${clean}`;
    }, onUpdate);
    return;
  }

  if (action === 'link') {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const selected = textarea.value.slice(start, end).trim();
    const text = selected || 'link text';
    const url = window.prompt('Enter URL (https://... or /path):', 'https://');
    if (!url) return;
    const markdown = `[${text}](${url.trim()})`;
    textarea.setRangeText(markdown, start, end, 'end');
    textarea.focus();
    if (onUpdate) onUpdate();
  }
}

function initNewsEditor() {
  const form = $('news-post-form');
  const contentEl = $('news-post-content');
  const uploadBtn = $('news-post-upload-btn');
  const fileInput = $('news-post-image-file');

  if (!form || !contentEl || !uploadBtn || !fileInput) return;

  form.querySelectorAll('[data-md-action]').forEach(btn => {
    btn.addEventListener('click', () => handleMarkdownAction(btn.getAttribute('data-md-action'), 'news-post-content', updateNewsPreview));
  });

  contentEl.addEventListener('input', updateNewsPreview);

  uploadBtn.addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    if (!fileInput.files || fileInput.files.length === 0) return;
    const file = fileInput.files[0];

    uploadBtn.disabled = true;
    uploadBtn.textContent = 'Uploading…';
    setUploadStatus('news-post-upload-status', 'Uploading image...');
    try {
      await uploadImage(file, 'news-post-content', updateNewsPreview);
      setUploadStatus('news-post-upload-status', 'Image uploaded and inserted into content.');
    } catch (err) {
      setUploadStatus('news-post-upload-status', err.message || 'Upload failed.', true);
    } finally {
      fileInput.value = '';
      uploadBtn.disabled = false;
      uploadBtn.textContent = 'Upload Image';
    }
  });

  updateNewsPreview();
}

function initAnnouncementEditor() {
  const form = $('announcement-form');
  const contentEl = $('announcement-content');
  const uploadBtn = $('announcement-upload-btn');
  const fileInput = $('announcement-image-file');

  if (!form || !contentEl || !uploadBtn || !fileInput) return;

  form.querySelectorAll('[data-md-action]').forEach(btn => {
    btn.addEventListener('click', () => handleMarkdownAction(btn.getAttribute('data-md-action'), 'announcement-content', updateAnnouncementPreview));
  });

  contentEl.addEventListener('input', updateAnnouncementPreview);

  uploadBtn.addEventListener('click', () => {
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    if (!fileInput.files || fileInput.files.length === 0) return;
    const file = fileInput.files[0];

    uploadBtn.disabled = true;
    uploadBtn.textContent = 'Uploading…';
    setUploadStatus('announcement-upload-status', 'Uploading image...');
    try {
      await uploadImage(file, 'announcement-content', updateAnnouncementPreview);
      setUploadStatus('announcement-upload-status', 'Image uploaded and inserted into content.');
    } catch (err) {
      setUploadStatus('announcement-upload-status', err.message || 'Upload failed.', true);
    } finally {
      fileInput.value = '';
      uploadBtn.disabled = false;
      uploadBtn.textContent = 'Upload Image';
    }
  });

  updateAnnouncementPreview();
}

// -- Weekly Preorders --
function toYMD(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function parseYMD(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd || '')) return null;
  const parsed = new Date(`${ymd}T12:00:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getWeekStartSunday(date = new Date()) {
  const start = new Date(date);
  start.setHours(12, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay());
  return start;
}

function formatDateTime(value) {
  if (!value) return '-';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatWeekRange(startDate, endDate) {
  const sameYear = startDate.getFullYear() === endDate.getFullYear();
  const startLabel = startDate.toLocaleDateString('en-US', sameYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
  const endLabel = endDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return `${startLabel} - ${endLabel}`;
}

function buildWeekOptions(currentWeekStart) {
  return [
    { offset: -1, label: 'Last week' },
    { offset: 0, label: 'Current Week' },
    { offset: 1, label: 'Next week' },
    { offset: 2, label: 'In 2 weeks' },
    { offset: 3, label: 'In 3 weeks' },
    { offset: 4, label: 'In 4 weeks' },
  ].map(({ offset, label }) => {
    const start = addDays(currentWeekStart, offset * 7);
    return {
      value: toYMD(start),
      label: `${label} (${formatWeekRange(start, addDays(start, 6))})`,
    };
  });
}

function setPreordersError(message = '') {
  const errorEl = $('preorders-error');
  if (!errorEl) return;
  if (!message) {
    errorEl.classList.add('hidden');
    errorEl.textContent = '';
    return;
  }
  showError(errorEl, message);
}

function setPreordersLoading(isLoading) {
  const loadingEl = $('preorders-loading');
  if (!loadingEl) return;
  loadingEl.classList.toggle('hidden', !isLoading);
  // The summary is hidden while loading, so printing then would give an empty page.
  $('preorders-print-btn').disabled = isLoading;
}

function renderPreorderAnalytics(summary) {
  const container = $('preorders-analytics');
  if (!container) return;
  const totals = summary?.totals || {};
  const cards = [
    { label: 'Orders', value: totals.orderCount ?? 0 },
    { label: 'Total Qty', value: totals.totalQty ?? 0 },
    { label: 'Customers', value: totals.uniqueCustomers ?? 0 },
    { label: 'Product Types', value: totals.productTypeCount ?? 0 },
  ];
  container.innerHTML = cards.map(card => `
    <div class="preorders-card">
      <div class="preorders-card__label">${escapeHtml(card.label)}</div>
      <div class="preorders-card__value">${Number(card.value).toLocaleString('en-US')}</div>
    </div>
  `).join('');
}

function renderPreorderProductTotals(summary) {
  const container = $('preorders-product-totals');
  if (!container) return;
  const rows = summary?.productTotals || [];

  if (rows.length === 0) {
    container.innerHTML = '<p style="color:var(--text-secondary)">No preorders for this week.</p>';
    return;
  }

  container.innerHTML = `
    <ul class="preorders-items">
      ${rows.map(row => `
        <li>
          <span>${escapeHtml(row.name)}</span>
          <strong>${Number(row.qty || 0).toLocaleString('en-US')}</strong>
        </li>
      `).join('')}
    </ul>
  `;
}

function renderPreorderOrders(summary) {
  const container = $('preorders-orders');
  if (!container) return;
  const orders = summary?.orders || [];

  if (orders.length === 0) {
    container.innerHTML = '<p style="color:var(--text-secondary)">No customer orders for this week.</p>';
    return;
  }

  container.innerHTML = `
    <div class="preorders-orders-table-wrap">
      <table class="admin-table preorders-orders-table">
        <colgroup>
          <col class="preorders-orders-col--customer">
          <col class="preorders-orders-col--contact">
          <col class="preorders-orders-col--items">
          <col class="preorders-orders-col--pickup">
          <col class="preorders-orders-col--notes">
          <col class="preorders-orders-col--actions">
        </colgroup>
        <thead>
          <tr>
            <th>Customer</th>
            <th>Contact</th>
            <th>Items</th>
            <th>Pickup</th>
            <th>Notes</th>
            <th><span class="no-print">Actions</span><span class="print-only">Payment</span></th>
          </tr>
        </thead>
        <tbody>
          ${orders.map((order) => {
            renderedOrdersById.set(order.orderId, order);
            const paymentStatus = String(order.paymentStatus || '').toUpperCase();
            const paymentMethod = String(order.paymentMethod || '').toUpperCase();
            const isOnlinePaid = paymentStatus === 'PAID' && paymentMethod === 'SQUARE';
            const isPaid = isOnlinePaid || !!order.paid;
            const smsHref = buildSmsHref(order.phone, buildConfirmationText(order, { paid: isPaid }));
            const textHtml = smsHref
              ? `<a class="btn btn--text-customer" data-order-id="${escapeHtml(order.orderId || '')}" href="${escapeHtml(smsHref)}">💬 Text ${escapeHtml(getFirstName(order.name) || 'customer')}</a>${textedToggleHtml(order)}`
              : '';
            const actionsHtml = textHtml + (isOnlinePaid
              ? '<span class="preorders-status-pill preorders-status-pill--online">Paid via Online</span>'
              : `<button class="btn ${isPaid ? 'btn--paid' : 'btn--mark-paid'}" data-order-id="${escapeHtml(order.orderId || '')}" data-paid="${isPaid ? 'true' : 'false'}">${isPaid ? 'Paid' : 'Mark Paid'}</button>
                 <button class="btn btn--reject" data-order-id="${escapeHtml(order.orderId || '')}" data-order-name="${escapeHtml(order.name || 'this customer')}">Reject</button>`);

            return `
              <tr>
                <td class="preorders-orders-cell--customer" data-label="Customer">
                  <strong>${escapeHtml(order.name || '-')}</strong><br>
                  <span class="preorders-meta">Placed ${escapeHtml(formatDateTime(order.createdAt))}</span>
                </td>
                <td class="preorders-orders-cell--contact" data-label="Contact">
                  <div>${escapeHtml(order.phone || '-')}</div>
                  <div class="preorders-meta">${escapeHtml(order.email || 'No email')}</div>
                </td>
                <td class="preorders-orders-cell--items" data-label="Items">
                  ${(Array.isArray(order.items) && order.items.length > 0)
                    ? `<div class="preorders-line-items">${order.items.map(item => `
                      <div class="preorders-line-item">
                        <strong>${Number(item.qty || 0)}x</strong> ${escapeHtml(item.name || '')}
                      </div>
                    `).join('')}</div>`
                    : '-'}
                </td>
                <td class="preorders-orders-cell--pickup" data-label="Pickup">${escapeHtml(order.pickupDate || '-')}</td>
                <td class="preorders-orders-cell--notes" data-label="Notes">${order.notes ? escapeHtml(order.notes) : '<span class="preorders-meta">None</span>'}</td>
                <td class="preorders-orders-cell--actions" data-label="Actions">
                  ${actionsHtml}
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  // Attach payment toggle handlers
  container.querySelectorAll('.btn--mark-paid, .btn--paid').forEach(btn => {
    btn.addEventListener('click', () => handleTogglePayment(btn));
  });

  // Attach reject button handlers
  container.querySelectorAll('.btn--reject').forEach(btn => {
    btn.addEventListener('click', () => handleRejectOrder(btn));
  });

  // Tapping Text opens Messages; record it so the order shows Texted ✓.
  container.querySelectorAll('.btn--text-customer').forEach(link => {
    link.addEventListener('click', () => {
      const toggle = container.querySelector(`.btn--texted[data-order-id="${CSS.escape(link.dataset.orderId || '')}"]`);
      if (toggle && toggle.dataset.texted !== 'true') setTexted(toggle, true);
    });
  });

  // Manual toggle, for texts sent from the new-preorder email.
  container.querySelectorAll('.btn--texted').forEach(btn => {
    btn.addEventListener('click', () => setTexted(btn, btn.dataset.texted !== 'true'));
  });
}

function formatTextedAt(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
}

function textedLabel(textedAt) {
  if (!textedAt) return 'Not texted';
  const when = formatTextedAt(textedAt);
  return when ? `Texted ✓ ${when}` : 'Texted ✓';
}

function textedToggleHtml(order) {
  const texted = !!order.textedAt;
  return `<button type="button" class="btn btn--texted${texted ? ' is-texted' : ''}" data-order-id="${escapeHtml(order.orderId || '')}" data-texted="${texted}" title="${texted ? 'Tap to clear' : 'Tap if you already texted them'}">${escapeHtml(textedLabel(order.textedAt))}</button>`;
}

function renderTexted(btn, textedAt) {
  const texted = !!textedAt;
  btn.dataset.texted = String(texted);
  btn.classList.toggle('is-texted', texted);
  btn.textContent = textedLabel(textedAt);
  btn.title = texted ? 'Tap to clear' : 'Tap if you already texted them';
}

async function setTexted(btn, texted) {
  const orderId = btn.dataset.orderId;
  if (!orderId) return;
  const previous = btn.dataset.texted === 'true';
  const previousLabel = btn.textContent;
  // Optimistic: the page may be backgrounded as Messages opens.
  renderTexted(btn, texted ? new Date().toISOString() : null);
  btn.disabled = true;
  try {
    const res = await authFetch(`${API_BASE}/api/admin/orders/${encodeURIComponent(orderId)}/texted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ texted }),
      keepalive: true,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to update texted status.');
    renderTexted(btn, data.textedAt);
    const order = renderedOrdersById.get(orderId);
    if (order) order.textedAt = data.textedAt || '';
  } catch (e) {
    btn.dataset.texted = String(previous);
    btn.classList.toggle('is-texted', previous);
    btn.textContent = previousLabel;
    setPreordersError(e.message || 'Failed to update texted status.');
  } finally {
    btn.disabled = false;
  }
}

// Orders as last rendered in the preorders table, so the Text link can be rebuilt
// when payment status changes without a full reload.
const renderedOrdersById = new Map();

function refreshTextLink(orderId, paid) {
  const order = renderedOrdersById.get(orderId);
  const link = document.querySelector(`.btn--text-customer[data-order-id="${CSS.escape(orderId)}"]`);
  if (!order || !link) return;
  const href = buildSmsHref(order.phone, buildConfirmationText(order, { paid }));
  if (href) link.href = href;
}

async function handleTogglePayment(btn) {
  const orderId = btn.dataset.orderId;
  if (!orderId) return;

  const currentlyPaid = btn.dataset.paid === 'true';
  const newPaid = !currentlyPaid;

  const originalText = btn.textContent;
  btn.textContent = 'Updating...';
  btn.disabled = true;

  try {
    const res = await authFetch(`${API_BASE}/api/admin/orders/${encodeURIComponent(orderId)}/pay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paid: newPaid }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Failed to update payment status.');
    }
    // Update button state
    btn.dataset.paid = newPaid ? 'true' : 'false';
    const order = renderedOrdersById.get(orderId);
    if (order) order.paid = newPaid;
    refreshTextLink(orderId, newPaid);
    btn.textContent = newPaid ? 'Paid' : 'Mark Paid';
    btn.className = `btn ${newPaid ? 'btn--paid' : 'btn--mark-paid'}`;
    btn.disabled = false;
    showToast(data.message || 'Payment status updated.');
  } catch (e) {
    setPreordersError(e.message || 'Failed to update payment status.');
    btn.textContent = originalText;
    btn.disabled = false;
  }
}

async function handleRejectOrder(btn) {
  const orderId = btn.dataset.orderId;
  const customerName = btn.dataset.orderName;
  if (!orderId) return;

  const confirmed = confirm(`Are you sure you want to reject ${customerName}'s order?\n\nThis will cancel the order, restore inventory, and notify the customer.`);
  if (!confirmed) return;

  const reason = prompt('Enter a reason for rejecting this order (optional):');
  // If user clicks Cancel on the prompt, abort the rejection
  if (reason === null) return;

  const originalText = btn.textContent;
  btn.textContent = 'Rejecting...';
  btn.disabled = true;

  try {
    const res = await authFetch(`${API_BASE}/api/admin/orders/${encodeURIComponent(orderId)}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reason.trim() || undefined }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Failed to reject order.');
    }
    showToast(data.message || 'Order rejected successfully.');
    // Reload the summary to reflect updated totals and remove the cancelled order
    const weekSelect = $('preorders-week-select');
    if (weekSelect) {
      loadPreorderSummary(weekSelect.value);
    }
  } catch (e) {
    setPreordersError(e.message || 'Failed to reject order.');
    btn.textContent = originalText;
    btn.disabled = false;
  }
}

function renderPreorderSummary(summary) {
  preorderSummaryCache = summary;
  const summaryEl = $('preorders-summary');
  const weekLabelEl = $('preorders-week-label');
  if (!summaryEl || !weekLabelEl) return;

  const start = parseYMD(summary?.weekStart || '');
  const end = parseYMD(summary?.weekEnd || '');
  const weekLabel = (start && end)
    ? formatWeekRange(start, end)
    : `${summary?.weekStart || ''} - ${summary?.weekEnd || ''}`;
  weekLabelEl.textContent = `Preorders for ${weekLabel} (Generated ${formatDateTime(summary?.generatedAt)})`;

  renderPreorderAnalytics(summary);
  renderPreorderProductTotals(summary);
  renderPreorderOrders(summary);
  summaryEl.classList.remove('hidden');
}

function initPreordersTab() {
  if (preordersReady) return;

  const weekSelect = $('preorders-week-select');
  const refreshBtn = $('preorders-refresh-btn');
  const printBtn = $('preorders-print-btn');
  const emailBtn = $('preorders-email-btn');
  const emailInput = $('preorders-email-input');

  if (!weekSelect || !refreshBtn || !printBtn || !emailBtn || !emailInput) return;

  const currentWeekStart = getWeekStartSunday(new Date());
  const options = buildWeekOptions(currentWeekStart);
  weekSelect.innerHTML = options
    .map(opt => `<option value="${opt.value}">${escapeHtml(opt.label)}</option>`)
    .join('');
  weekSelect.value = toYMD(currentWeekStart);

  if (!emailInput.value.trim()) {
    emailInput.value = DEFAULT_SUMMARY_EMAIL;
  }

  weekSelect.addEventListener('change', () => {
    loadPreorderSummary(weekSelect.value);
  });
  refreshBtn.addEventListener('click', () => {
    loadPreorderSummary(weekSelect.value);
  });
  printBtn.addEventListener('click', printWeeklyChecklists);
  emailBtn.addEventListener('click', sendPreorderSummaryEmail);

  preordersReady = true;
}

// Opens the order checklist PDF (bake list, packing cards, pickup list) in a new tab.
async function openChecklistPdf(input) {
  if (!input.orders.length) {
    showToast('No orders to print yet.', 'error');
    return;
  }
  // Open the tab during the click, or the browser blocks it as a pop-up.
  const tab = window.open('', '_blank');
  if (!tab) {
    showToast('Allow pop-ups for this site, then click Print again.', 'error', 5000);
    return;
  }
  tab.document.title = 'Order checklists';
  tab.document.body.textContent = 'Building your PDF...';
  try {
    const { printChecklists } = await import('./checklist-pdf.js');
    await printChecklists(tab, input);
  } catch (e) {
    console.error('Checklist PDF failed:', e);
    tab.close();
    showToast('Could not build the PDF. Please try again.', 'error', 5000);
  }
}

function printWeeklyChecklists() {
  const summary = preorderSummaryCache;
  if (!summary) {
    showToast('Load the preorders first, then print.', 'error');
    return;
  }
  openChecklistPdf({
    event: { name: 'Saturday Market', pickupDate: summary.weekEnd, pickupLocation: 'Castell Street Market' },
    // `paid` follows the Mark Paid button, so toggles print without a refresh.
    orders: (summary.orders || []).map(o => ({ ...o, paymentStatus: o.paid ? 'PAID' : 'UNPAID' })),
    showPayment: true,
  });
}

async function loadPreorderSummary(weekStartOverride = '') {
  initPreordersTab();
  const weekSelect = $('preorders-week-select');
  const summaryEl = $('preorders-summary');
  if (!weekSelect || !summaryEl) return;

  const weekStart = weekStartOverride || weekSelect.value || toYMD(getWeekStartSunday(new Date()));
  if (weekSelect.value !== weekStart) {
    weekSelect.value = weekStart;
  }

  setPreordersError('');
  setPreordersLoading(true);
  summaryEl.classList.add('hidden');
  preorderSummaryCache = null; // never print a week that is no longer on screen

  try {
    const res = await authFetch(`${API_BASE}/api/admin/preorders/summary?weekStart=${encodeURIComponent(weekStart)}`);
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Failed to load preorder summary.');
    }
    renderPreorderSummary(data.summary || {
      weekStart,
      weekEnd: toYMD(addDays(parseYMD(weekStart) || getWeekStartSunday(new Date()), 6)),
      generatedAt: new Date().toISOString(),
      totals: { orderCount: 0, totalQty: 0, uniqueCustomers: 0, productTypeCount: 0 },
      productTotals: [],
      orders: [],
    });
  } catch (e) {
    setPreordersError(e.message || 'Failed to load preorder summary.');
  } finally {
    setPreordersLoading(false);
  }
}

async function sendPreorderSummaryEmail() {
  const emailInput = $('preorders-email-input');
  const emailBtn = $('preorders-email-btn');
  const weekSelect = $('preorders-week-select');
  if (!emailInput || !emailBtn || !weekSelect) return;

  const toEmail = emailInput.value.trim();
  if (toEmail && !EMAIL_REGEX.test(toEmail)) {
    setPreordersError('Please enter a valid email address.');
    return;
  }

  setPreordersError('');
  const originalText = emailBtn.textContent;
  emailBtn.textContent = 'Sending...';
  emailBtn.disabled = true;

  try {
    const res = await authFetch(`${API_BASE}/api/admin/preorders/email-summary`, {
      method: 'POST',
      body: JSON.stringify({
        weekStart: weekSelect.value,
        toEmail,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || 'Failed to send summary email.');
    }
    showToast(data.message || `Summary emailed to ${toEmail || DEFAULT_SUMMARY_EMAIL}`);
  } catch (e) {
    setPreordersError(e.message || 'Failed to send summary email.');
  } finally {
    emailBtn.textContent = originalText;
    emailBtn.disabled = false;
  }
}

// -- Product Inventory --
async function loadInventory() {
  const container = $('inventory-list');
  if (!inventoryCache.length) container.innerHTML = '<p style="color:var(--text-secondary)">Loading...</p>';

  try {
    const [res] = await Promise.all([
      authFetch(`${API_BASE}/api/admin/inventory`),
      loadMenuDefaults(),
    ]);
    const data = await res.json();
    const products = sortProducts(data.products || []);
    inventoryCache = products;
    smProducts = []; // special markets editor re-reads the catalog

    if (products.length === 0) {
      container.innerHTML = `
        <p style="color:var(--text-secondary)">
          No inventory configured yet.
          <button class="btn btn--sm btn--outline" style="margin-left:var(--space-4)" id="init-inventory-inline-btn">Initialize from Menu</button>
        </p>
      `;
      const initBtn = $('init-inventory-inline-btn');
      if (initBtn) initBtn.addEventListener('click', initInventory);
      return;
    }

    const showArchived = $('inventory-show-archived')?.checked;
    const visible = products.filter(p => showArchived || !p.archived);
    const archivedCount = products.length - products.filter(p => !p.archived).length;

    container.innerHTML = `
      <table class="admin-table">
        <thead>
          <tr>
            <th>Product</th>
            <th>SKU</th>
            <th>Weekly Qty</th>
            <th>Current Qty</th>
            <th>Available</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${visible.map(p => {
            const d = productWithDefaults(p);
            const thumb = d.image
              ? `<img class="inv-thumb" src="${escapeHtml(d.image)}" alt="" loading="lazy">`
              : '<span class="inv-thumb" aria-hidden="true"></span>';
            const tags = [
              p.archived ? '<span class="inv-tag">Archived</span>' : '',
              p.custom ? '<span class="inv-tag">New</span>' : '',
            ].join('');
            const sku = escapeHtml(p.sku);
            return `
            <tr data-inv-sku="${sku}" class="${p.archived ? 'inv-row--archived' : ''}">
              <td><span class="inv-product">${thumb}<span>${escapeHtml(d.name)} <span style="color:var(--text-secondary);font-size:var(--text-xs)">$${Number(d.price).toFixed(2)}</span>${tags}</span></span></td>
              <td>${sku}</td>
              <td><input type="number" min="0" value="${Number(p.weeklyQty) || 0}" data-field="weeklyQty" style="width:80px;padding:4px 8px;border:1px solid var(--border-color);border-radius:4px;font-size:var(--text-sm)" ${p.archived ? 'disabled' : ''}></td>
              <td><input type="number" min="0" value="${Number(p.currentQty) || 0}" data-field="currentQty" style="width:80px;padding:4px 8px;border:1px solid var(--border-color);border-radius:4px;font-size:var(--text-sm)" ${p.archived ? 'disabled' : ''}></td>
              <td><input type="checkbox" ${p.available ? 'checked' : ''} data-field="available" ${p.archived ? 'disabled' : ''}></td>
              <td>
                ${p.archived
                  ? `<button class="btn btn--sm btn--outline" data-product-restore="${sku}">Restore</button>`
                  : `<button class="btn btn--sm btn--primary" onclick="saveInventoryItem('${sku}')">Save</button>
                     <button class="btn btn--sm btn--outline" data-product-edit="${sku}">Edit details</button>`}
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
      ${archivedCount && !showArchived ? `<p class="editor-hint">${archivedCount} archived product${archivedCount > 1 ? 's' : ''} hidden.</p>` : ''}
    `;
    updateInventoryBadge();
  } catch (e) {
    container.innerHTML = `<p class="form-error">${escapeHtml(e.message)}</p>`;
  }
}

window.saveInventoryItem = async function(sku) {
  const row = document.querySelector(`tr[data-inv-sku="${sku}"]`);
  if (!row) return;

  const weeklyInput = row.querySelector('[data-field="weeklyQty"]');
  const currentInput = row.querySelector('[data-field="currentQty"]');
  const availableInput = row.querySelector('[data-field="available"]');
  const errorEl = $('inventory-error');
  errorEl.classList.add('hidden');

  const payload = {
    weeklyQty: parseInt(weeklyInput.value, 10),
    currentQty: parseInt(currentInput.value, 10),
    available: availableInput.checked,
  };

  if (isNaN(payload.weeklyQty) || payload.weeklyQty < 0) {
    showError(errorEl, 'Weekly quantity must be a non-negative number.');
    return;
  }
  if (isNaN(payload.currentQty) || payload.currentQty < 0) {
    showError(errorEl, 'Current quantity must be a non-negative number.');
    return;
  }

  try {
    const res = await authFetch(`${API_BASE}/api/admin/inventory/${encodeURIComponent(sku)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || 'Failed to update inventory.');
    }

    showToast('Inventory saved');
    loadInventory();
  } catch (e) {
    showError(errorEl, e.message);
  }
};

async function resetInventory() {
  if (!confirm('Reset all products to their weekly default quantities? This will overwrite current quantities.')) {
    return;
  }

  const errorEl = $('inventory-error');
  errorEl.classList.add('hidden');

  try {
    const res = await authFetch(`${API_BASE}/api/admin/inventory/reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || 'Failed to reset inventory.');
    }

    const data = await res.json();
    alert(data.message || 'Inventory reset successfully.');
    loadInventory();
  } catch (e) {
    showError(errorEl, e.message);
  }
}

async function initInventory() {
  if (!confirm('Initialize inventory from menu? This creates entries for all products with 0 quantities. You can then set weekly quantities.')) {
    return;
  }

  const errorEl = $('inventory-error');
  errorEl.classList.add('hidden');

  try {
    const res = await authFetch(`${API_BASE}/api/admin/inventory`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

    if (!res.ok) {
      const data = await res.json();
      throw new Error(data.message || 'Failed to initialize inventory.');
    }

    loadInventory();
  } catch (e) {
    showError(errorEl, e.message);
  }
}

// -- Init --
export function initAdmin() {
  // Login form
  const loginForm = $('login-form');
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorEl = $('login-error');
    errorEl.classList.add('hidden');
    const password = $('admin-password').value;

    try {
      await login(password);
      showAdmin();
    } catch (err) {
      showError(errorEl, err.message);
    }
  });

  // Header refresh button
  $('header-refresh-btn').addEventListener('click', () => window.location.reload());

  // Skip date form
  $('skip-date-form').addEventListener('submit', addSkipDate);

  // Announcement form
  $('announcement-form').addEventListener('submit', addAnnouncement);
  $('announcement-cancel-edit-btn').addEventListener('click', window.cancelAnnouncementEdit);

  // News post form
  $('news-post-form').addEventListener('submit', addNewsPost);
  $('news-post-cancel-edit-btn').addEventListener('click', window.cancelNewsPostEdit);

  // Inventory reset button
  $('reset-inventory-btn').addEventListener('click', resetInventory);

  commandCenter.init();
  trafficView.init();
  bakeListView.init();
  salesView.init();
  initSpecialMarketsTab();
  initProductCatalog();

  initNewsEditor();
  initAnnouncementEditor();
  initTabs();

  // Dirty tracking on all admin form inputs
  document.querySelectorAll('#admin-content input:not([data-no-dirty]), #admin-content textarea:not([data-no-dirty]), #admin-content select:not([data-no-dirty])').forEach(el => {
    el.addEventListener('input', markDirty);
    el.addEventListener('change', markDirty);
  });
}

// ═══════════════════════════════════════════════════════════════════
// Special Markets — one-off prepaid preorder events
// ═══════════════════════════════════════════════════════════════════

const SM_TZ = 'America/Chicago';
const SM_PREVIEW_KEY = 'kb_special_preview';
const SM_STATE_LABEL = {
  draft: 'Draft',
  scheduled: 'Published · hidden until announce time',
  announced: 'Announced · not open yet',
  open: 'Open for orders',
  soldout: 'Sold out',
  closed: 'Closed',
  archived: 'Archived',
};
let smCache = [];
let smProducts = [];
let smEditing = null; // event object being edited, or null for new

function smChip(state, id = '') {
  const idAttr = id ? ` id="${id}"` : '';
  return `<span${idAttr} class="sm-chip sm-chip--${escapeHtml(state)}">${escapeHtml(SM_STATE_LABEL[state] || state)}</span>`;
}

function smFormatCT(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-US', { timeZone: SM_TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function smFormatDate(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  if (!y) return ymd || '';
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

/** "2026-11-21T23:59" Central -> epoch ms (mirrors the server helper; used for Preview only). */
function smCentralToMs(local) {
  const asUtc = Date.parse(`${local}:00Z`);
  if (Number.isNaN(asUtc)) return NaN;
  const offset = (date) => {
    const tz = new Intl.DateTimeFormat('en-US', { timeZone: SM_TZ, timeZoneName: 'longOffset' })
      .formatToParts(date).find(p => p.type === 'timeZoneName')?.value || '';
    const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(tz);
    return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : -360;
  };
  const off = offset(new Date(asUtc));
  let utc = asUtc - off * 60000;
  const off2 = offset(new Date(utc));
  if (off2 !== off) utc = asUtc - off2 * 60000;
  return utc;
}

async function smEnsureProducts() {
  if (smProducts.length) return smProducts;
  const res = await authFetch(`${API_BASE}/api/admin/inventory`);
  const data = await res.json();
  smProducts = (data.products || []).filter(p => !p.archived).slice().sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name));
  if (!smProducts.length) throw new Error('No products found. Open the Inventory tab and click "Initialize from Menu" first.');
  return smProducts;
}

async function loadSpecialMarkets() {
  const list = $('sm-list');
  const errorEl = $('sm-list-error');
  errorEl.classList.add('hidden');
  if (!smCache.length) list.innerHTML = '<p style="color:var(--text-secondary)">Loading...</p>';
  try {
    const res = await authFetch(`${API_BASE}/api/admin/special-markets`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to load special markets.');
    smCache = data.specialMarkets || [];
    renderSpecialMarketList();
  } catch (e) {
    list.innerHTML = '';
    showError(errorEl, e.message);
  }
}

function renderSpecialMarketList() {
  const list = $('sm-list');
  if (!smCache.length) {
    list.innerHTML = '<p style="color:var(--text-secondary)">No special markets yet. Click <strong>+ New Special Market</strong> to set up your first one.</p>';
    return;
  }
  list.innerHTML = `<div class="sm-cards">${smCache.map(ev => {
    const total = ev.items.reduce((s, i) => s + i.totalQty, 0);
    const sold = ev.items.reduce((s, i) => s + i.sold, 0);
    return `
      <article class="sm-card">
        <div class="sm-card__top">
          <h3 class="sm-card__name">${escapeHtml(ev.name)}</h3>
          ${smChip(ev.state)}
        </div>
        <div class="sm-card__meta">
          <span><strong>Orders:</strong> ${escapeHtml(smFormatCT(ev.opensAt))} &rarr; ${escapeHtml(smFormatCT(ev.closesAt))}</span>
          <span><strong>Pickup:</strong> ${escapeHtml(smFormatDate(ev.pickupDate))}${ev.pickupWindow ? `, ${escapeHtml(ev.pickupWindow)}` : ''}</span>
          <span><strong>Sold:</strong> ${sold} / ${total}</span>
        </div>
        <div class="sm-card__actions">
          <button type="button" class="btn btn--sm btn--outline" data-sm-edit="${escapeHtml(ev.id)}">Edit</button>
          <button type="button" class="btn btn--sm btn--outline" data-sm-orders="${escapeHtml(ev.id)}">Orders &amp; bake list</button>
          ${ev.status === 'PUBLISHED' ? `<a class="btn btn--sm btn--outline" href="/special-preorder.html?event=${encodeURIComponent(ev.id)}" target="_blank" rel="noopener">View live page</a>` : ''}
        </div>
      </article>`;
  }).join('')}</div>`;
}

function smRenderItems(ev) {
  const byKey = new Map((ev?.items || []).map(i => [i.sku, i]));
  const rows = smProducts.map(p => {
    const it = byKey.get(p.sku);
    const on = !!it && it.totalQty > 0;
    const sold = it?.sold || 0;
    return `
      <tr data-sm-sku="${escapeHtml(p.sku)}" class="${on ? '' : 'is-off'}">
        <td><input type="checkbox" data-sm-field="on" ${on ? 'checked' : ''} ${sold > 0 ? 'disabled title="Has orders"' : ''} aria-label="Offer ${escapeHtml(p.name)}"></td>
        <td>${escapeHtml(p.name)}${p.available ? '' : ' <span style="color:var(--text-secondary);font-size:var(--text-xs)">(hidden on weekly menu)</span>'}</td>
        <td>$${Number(p.price).toFixed(2)}</td>
        <td><input type="number" min="${sold}" max="999" value="${it ? it.totalQty : 0}" data-sm-field="qty" aria-label="Quantity for ${escapeHtml(p.name)}"></td>
        <td><input type="number" min="1" max="99" value="${it ? it.maxPerOrder : 6}" data-sm-field="max" aria-label="Max per order for ${escapeHtml(p.name)}"></td>
        <td>${sold}</td>
      </tr>`;
  }).join('');
  const soldTotal = (ev?.items || []).reduce((s, i) => s + (i.sold || 0), 0);
  $('sm-items').innerHTML = `
    <table>
      <thead><tr><th>Offer</th><th>Product</th><th>Price</th><th>Qty to bake</th><th>Max / order</th><th>Sold</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr class="sm-items__total"><td></td><td>Total</td><td></td><td id="sm-items-total">0</td><td></td><td>${soldTotal}</td></tr></tfoot>
    </table>`;
  smUpdateItemTotal();
}

function smUpdateItemTotal() {
  let total = 0;
  document.querySelectorAll('#sm-items tr[data-sm-sku]').forEach(row => {
    const box = row.querySelector('[data-sm-field="on"]');
    const on = box.checked;
    row.classList.toggle('is-off', !on);
    if (on) total += Math.max(0, parseInt(row.querySelector('[data-sm-field="qty"]').value, 10) || 0);
  });
  const el = $('sm-items-total');
  if (el) el.textContent = total;
}

async function openSpecialEditor(ev = null) {
  const form = $('sm-form');
  $('sm-error').classList.add('hidden');
  $('sm-orders').classList.add('hidden');
  try {
    await smEnsureProducts();
  } catch (e) {
    showError($('sm-list-error'), e.message);
    return;
  }
  smEditing = ev;
  $('sm-form-title').textContent = ev ? `Edit: ${ev.name}` : 'New Special Market';
  $('sm-form-state').outerHTML = ev ? smChip(ev.state, 'sm-form-state') : '<span id="sm-form-state" class="sm-chip"></span>';
  $('sm-name').value = ev?.name || '';
  $('sm-button-label').value = ev?.buttonLabel || '';
  $('sm-tagline').value = ev?.tagline || '';
  $('sm-description').value = ev?.description || '';
  $('sm-opens-at').value = ev?.opensAtLocal || '';
  $('sm-closes-at').value = ev?.closesAtLocal || '';
  $('sm-announce-at').value = ev?.announceAtLocal || '';
  $('sm-pickup-date').value = ev?.pickupDate || '';
  $('sm-pickup-window').value = ev ? (ev.pickupWindow || '') : '9:00 AM – 12:00 PM';
  $('sm-pickup-location').value = ev ? (ev.pickupLocation || '') : 'Castell Street Market, New Braunfels';
  $('sm-pickup-notes').value = ev?.pickupNotes || '';
  smRenderItems(ev);

  const published = ev?.status === 'PUBLISHED';
  $('sm-publish-btn').textContent = published ? 'Save Changes (stays live)' : 'Publish';
  $('sm-save-btn').classList.toggle('hidden', published);
  $('sm-unpublish-btn').classList.toggle('hidden', !published);
  $('sm-archive-btn').classList.toggle('hidden', !ev || ev.status === 'ARCHIVED');
  const anySold = (ev?.items || []).some(i => i.sold > 0);
  $('sm-delete-btn').classList.toggle('hidden', !ev || anySold);

  form.classList.remove('hidden');
  clearDirty();
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeSpecialEditor() {
  $('sm-form').classList.add('hidden');
  smEditing = null;
  clearDirty();
}

function collectSpecialForm(status) {
  const items = [];
  document.querySelectorAll('#sm-items tr[data-sm-sku]').forEach(row => {
    const box = row.querySelector('[data-sm-field="on"]');
    const qty = parseInt(row.querySelector('[data-sm-field="qty"]').value, 10) || 0;
    const maxPerOrder = parseInt(row.querySelector('[data-sm-field="max"]').value, 10) || 6;
    // Disabled boxes are items with orders: always keep them on the event
    if (box.checked || box.disabled) items.push({ sku: row.dataset.smSku, qty, maxPerOrder });
  });
  return {
    name: $('sm-name').value.trim(),
    buttonLabel: $('sm-button-label').value.trim(),
    tagline: $('sm-tagline').value.trim(),
    description: $('sm-description').value.trim(),
    opensAtLocal: $('sm-opens-at').value,
    closesAtLocal: $('sm-closes-at').value,
    announceAtLocal: $('sm-announce-at').value,
    pickupDate: $('sm-pickup-date').value,
    pickupWindow: $('sm-pickup-window').value.trim(),
    pickupLocation: $('sm-pickup-location').value.trim(),
    pickupNotes: $('sm-pickup-notes').value.trim(),
    status,
    items,
  };
}

async function saveSpecialMarketForm(status) {
  const errorEl = $('sm-error');
  errorEl.classList.add('hidden');
  const payload = collectSpecialForm(status);

  if (status === 'PUBLISHED' && smEditing?.status !== 'PUBLISHED') {
    const totalQty = payload.items.reduce((s, i) => s + i.qty, 0);
    if (!confirm(`Publish "${payload.name}"?\n\nThe SPECIAL button goes live on the website and customers can order up to ${totalQty} items once preorders open.`)) return;
  }
  if (status === 'DRAFT' && smEditing?.status === 'PUBLISHED') {
    if (!confirm('Unpublish? The button disappears from the website and no new orders can be placed. Existing orders are kept.')) return;
  }
  if (status === 'ARCHIVED') {
    if (!confirm('Archive this event? It will be hidden from the website. Orders are kept.')) return;
  }

  const isNew = !smEditing;
  const url = isNew
    ? `${API_BASE}/api/admin/special-markets`
    : `${API_BASE}/api/admin/special-markets/${encodeURIComponent(smEditing.id)}`;
  const buttons = document.querySelectorAll('#sm-form .sm-actions .btn');
  buttons.forEach(b => { b.disabled = true; });
  try {
    const res = await authFetch(url, { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(payload) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to save.');
    showToast(status === 'PUBLISHED' ? 'Published' : status === 'ARCHIVED' ? 'Archived' : 'Saved');
    await loadSpecialMarkets();
    const fresh = smCache.find(e => e.id === data.specialMarket?.id) || data.specialMarket;
    if (status === 'ARCHIVED') closeSpecialEditor();
    else await openSpecialEditor(fresh);
  } catch (e) {
    showError(errorEl, e.message);
  } finally {
    buttons.forEach(b => { b.disabled = false; });
  }
}

async function deleteSpecialMarketForm() {
  if (!smEditing) return;
  if (!confirm(`Delete "${smEditing.name}" permanently? This can't be undone.`)) return;
  try {
    const res = await authFetch(`${API_BASE}/api/admin/special-markets/${encodeURIComponent(smEditing.id)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to delete.');
    showToast('Deleted');
    closeSpecialEditor();
    loadSpecialMarkets();
  } catch (e) {
    showError($('sm-error'), e.message);
  }
}

function previewSpecialMarket() {
  const f = collectSpecialForm(smEditing?.status || 'DRAFT');
  const productMap = new Map(smProducts.map(p => [p.sku, p]));
  const soldMap = new Map((smEditing?.items || []).map(i => [i.sku, i.sold || 0]));
  const opensMs = smCentralToMs(f.opensAtLocal);
  const closesMs = smCentralToMs(f.closesAtLocal) + 59999;
  const preview = {
    id: smEditing?.id || 'preview',
    name: f.name || 'Untitled special market',
    tagline: f.tagline,
    description: f.description,
    buttonLabel: f.buttonLabel || f.name,
    opensAt: Number.isNaN(opensMs) ? '' : new Date(opensMs).toISOString(),
    closesAt: Number.isNaN(closesMs) ? '' : new Date(closesMs).toISOString(),
    pickupDate: f.pickupDate,
    pickupWindow: f.pickupWindow,
    pickupLocation: f.pickupLocation,
    pickupNotes: f.pickupNotes,
    state: 'open',
    items: f.items.filter(i => i.qty > 0 && productMap.has(i.sku)).map(i => ({
      sku: i.sku,
      name: productMap.get(i.sku).name,
      price: Number(productMap.get(i.sku).price),
      maxPerOrder: i.maxPerOrder,
      currentQty: Math.max(0, i.qty - (soldMap.get(i.sku) || 0)),
    })),
  };
  try {
    localStorage.setItem(SM_PREVIEW_KEY, JSON.stringify(preview));
  } catch {
    showError($('sm-error'), 'Preview needs browser storage enabled.');
    return;
  }
  window.open('/special-preorder.html?preview=1', '_blank');
}

async function loadSpecialOrders(id) {
  const wrap = $('sm-orders');
  closeSpecialEditor();
  wrap.classList.remove('hidden');
  wrap.innerHTML = '<p style="color:var(--text-secondary)">Loading orders...</p>';
  wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const res = await authFetch(`${API_BASE}/api/admin/special-markets/${encodeURIComponent(id)}/orders`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || 'Failed to load orders.');
    renderSpecialOrders(id, data);
  } catch (e) {
    wrap.innerHTML = `<p class="form-error">${escapeHtml(e.message)}</p>`;
  }
}

let smOrdersData = null; // event + orders on screen, for Print

function printSpecialChecklists() {
  if (!smOrdersData) return;
  openChecklistPdf({
    event: smOrdersData.specialMarket,
    // Special markets are prepaid: only paid, active orders belong on the lists.
    orders: smOrdersData.orders.filter(o => o.status !== 'CANCELLED' && o.paymentStatus === 'PAID'),
    showPayment: false,
  });
}

function renderSpecialOrders(id, data) {
  smOrdersData = data;
  const ev = data.specialMarket;
  const money = c => `$${(Number(c || 0) / 100).toFixed(2)}`;
  const totalItems = data.totals.reduce((s, t) => s + t.qty, 0);
  const stuckCount = data.orders.filter(o => o.stuck).length;
  const orderRows = data.orders.map(o => {
    const cancelled = o.status === 'CANCELLED';
    const statusText = cancelled ? 'Cancelled' : o.paymentStatus === 'PAID' ? 'Paid' : o.stuck ? 'Stuck: payment not confirmed' : 'Processing payment';
    let action = '';
    if (!cancelled && o.paymentStatus === 'PAID') {
      action = `<button type="button" class="btn btn--sm btn--outline sm-btn-danger" data-sm-reject="${escapeHtml(o.orderId)}" data-sm-paid="1">Cancel</button>`;
    } else if (!cancelled && o.stuck) {
      action = `<button type="button" class="btn btn--sm btn--outline" data-sm-reject="${escapeHtml(o.orderId)}">Release</button>`;
    }
    return `<tr class="${cancelled ? 'sm-order-row--cancelled' : ''} ${o.stuck ? 'sm-order-row--stuck' : ''}">
      <td><strong>${escapeHtml(o.name)}</strong><br><span style="font-size:var(--text-xs);color:var(--text-secondary)">#${escapeHtml(o.orderId.slice(0, 8))}</span></td>
      <td>${escapeHtml(o.phone)}<br>${escapeHtml(o.email)}</td>
      <td>${o.items.map(i => `${Number(i.qty)}&times; ${escapeHtml(i.name)}`).join('<br>')}</td>
      <td>${money(o.totalPaidCents || o.totalCents)}</td>
      <td>${escapeHtml(statusText)}</td>
      <td>${escapeHtml(o.notes)}</td>
      <td class="no-print">${action}</td>
    </tr>`;
  }).join('');

  $('sm-orders').innerHTML = `
    <div class="sm-orders__head">
      <div>
        <h3 class="print-heading" style="margin:0">${escapeHtml(ev.name)} &middot; Orders</h3>
        <p style="margin:var(--space-1) 0 0;color:var(--text-secondary);font-size:var(--text-sm)">Pickup ${escapeHtml(smFormatDate(ev.pickupDate))}${ev.pickupWindow ? `, ${escapeHtml(ev.pickupWindow)}` : ''}${ev.pickupLocation ? ` &middot; ${escapeHtml(ev.pickupLocation)}` : ''}</p>
      </div>
      <div class="sm-actions no-print">
        <button type="button" class="btn btn--sm btn--outline" data-sm-refresh-orders="${escapeHtml(id)}">Refresh</button>
        <button type="button" class="btn btn--sm btn--primary" data-sm-print>Print</button>
        <button type="button" class="btn btn--sm btn--outline" data-sm-close-orders>Close</button>
      </div>
    </div>
    <div class="sm-orders__stats">
      <div class="sm-stat"><strong>${data.paidOrderCount}</strong><span>Paid orders</span></div>
      <div class="sm-stat"><strong>${totalItems}</strong><span>Items to bake</span></div>
      <div class="sm-stat"><strong>${money(data.revenueCents)}</strong><span>Sales (before fees)</span></div>
    </div>
    ${stuckCount ? `<div class="banner banner--warning mb-4">${stuckCount} order${stuckCount > 1 ? 's are' : ' is'} stuck waiting on payment. Check Square for a matching charge. If there isn't one, click <strong>Release</strong> to put the items back in stock.</div>` : ''}
    <h4 style="margin:var(--space-4) 0 var(--space-2)">Bake list</h4>
    ${data.totals.length ? `<div class="sm-table-wrap"><table class="admin-table" style="min-width:0"><thead><tr><th>Product</th><th>Qty</th></tr></thead><tbody>
      ${data.totals.map(t => `<tr><td>${escapeHtml(t.name)}</td><td>${Number(t.qty)}</td></tr>`).join('')}
    </tbody></table></div>` : '<p style="color:var(--text-secondary)">No paid orders yet.</p>'}
    <h4 style="margin:var(--space-6) 0 var(--space-2)">Customers</h4>
    ${data.orders.length ? `<div class="sm-table-wrap"><table class="admin-table"><thead><tr>
      <th>Customer</th><th>Contact</th><th>Items</th><th>Paid</th><th>Status</th><th>Comments</th><th class="no-print"></th>
    </tr></thead><tbody>${orderRows}</tbody></table></div>` : '<p style="color:var(--text-secondary)">No orders yet.</p>'}`;
}

async function rejectSpecialOrder(orderId, wasPaid, eventId) {
  const msg = wasPaid
    ? 'Cancel this paid order?\n\nThe items go back in stock and the customer gets a cancellation email.\n\nYou must issue the refund yourself in the Square dashboard.'
    : 'Release this stuck order? The items go back in stock.';
  if (!confirm(msg)) return;
  try {
    const res = await authFetch(`${API_BASE}/api/admin/orders/${encodeURIComponent(orderId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason: wasPaid ? '' : 'Payment was not completed.' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to cancel order.');
    showToast(wasPaid ? 'Order cancelled. Refund it in Square.' : 'Released', 'success', 4000);
    loadSpecialOrders(eventId);
    loadSpecialMarkets();
  } catch (e) {
    showToast(e.message, 'error', 4000);
  }
}

function initSpecialMarketsTab() {
  const panel = $('panel-specialMarkets');
  if (!panel) return;
  let ordersEventId = null;

  $('sm-new-btn').addEventListener('click', () => openSpecialEditor(null));
  $('sm-cancel-btn').addEventListener('click', closeSpecialEditor);
  $('sm-save-btn').addEventListener('click', () => saveSpecialMarketForm('DRAFT'));
  $('sm-publish-btn').addEventListener('click', () => saveSpecialMarketForm('PUBLISHED'));
  $('sm-unpublish-btn').addEventListener('click', () => saveSpecialMarketForm('DRAFT'));
  $('sm-archive-btn').addEventListener('click', () => saveSpecialMarketForm('ARCHIVED'));
  $('sm-delete-btn').addEventListener('click', deleteSpecialMarketForm);
  $('sm-preview-btn').addEventListener('click', previewSpecialMarket);
  $('sm-items').addEventListener('input', smUpdateItemTotal);
  $('sm-items').addEventListener('change', (e) => {
    // Checking an item with qty 0 gives it a starting quantity
    if (e.target.matches('[data-sm-field="on"]') && e.target.checked) {
      const qty = e.target.closest('tr').querySelector('[data-sm-field="qty"]');
      if (!parseInt(qty.value, 10)) qty.value = 10;
    }
    smUpdateItemTotal();
  });

  panel.addEventListener('click', (e) => {
    const edit = e.target.closest('[data-sm-edit]');
    if (edit) { openSpecialEditor(smCache.find(ev => ev.id === edit.dataset.smEdit)); return; }
    const orders = e.target.closest('[data-sm-orders]');
    if (orders) { ordersEventId = orders.dataset.smOrders; loadSpecialOrders(ordersEventId); return; }
    const refresh = e.target.closest('[data-sm-refresh-orders]');
    if (refresh) { loadSpecialOrders(refresh.dataset.smRefreshOrders); return; }
    if (e.target.closest('[data-sm-print]')) { printSpecialChecklists(); return; }
    if (e.target.closest('[data-sm-close-orders]')) { $('sm-orders').classList.add('hidden'); return; }
    const reject = e.target.closest('[data-sm-reject]');
    if (reject) rejectSpecialOrder(reject.dataset.smReject, reject.dataset.smPaid === '1', ordersEventId);
  });
}

// ═══════════════════════════════════════════════════════════════════
// Product catalog — add new products, edit details, upload photos, archive
// ═══════════════════════════════════════════════════════════════════

const PRODUCT_MAX_PHOTO_PX = 1200;
let menuDefaults = null; // { categories, bySku } from /content/menu.json
let productEditing = null; // product being edited, or null for new
let productImage = '';

async function loadMenuDefaults() {
  if (menuDefaults) return menuDefaults;
  try {
    const res = await fetch('/content/menu.json', { cache: 'no-cache' });
    const data = await res.json();
    menuDefaults = {
      categories: data.categories || [],
      order: new Map((data.items || []).map((i, idx) => [i.sku, idx])),
      bySku: new Map((data.items || []).map(i => [i.sku, i])),
    };
  } catch {
    menuDefaults = { categories: [], order: new Map(), bySku: new Map() };
  }
  return menuDefaults;
}

/** Inventory fields override menu.json defaults (same rule as the public site). */
function productWithDefaults(p) {
  const base = menuDefaults?.bySku.get(p.sku) || {};
  const merged = { description: '', allergens: [], image: '', seasonal: false, topSeller: false, ...base };
  for (const [k, v] of Object.entries(p)) {
    if (v !== undefined && v !== null && v !== '') merged[k] = v;
  }
  return merged;
}

function sortProducts(products) {
  const catOrder = new Map((menuDefaults?.categories || []).map((c, i) => [c.id, i]));
  const menuOrder = menuDefaults?.order || new Map();
  return products.slice().sort((a, b) =>
    (catOrder.get(a.category) ?? 99) - (catOrder.get(b.category) ?? 99)
    || (menuOrder.get(a.sku) ?? 999) - (menuOrder.get(b.sku) ?? 999)
    || String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    || a.sku.localeCompare(b.sku));
}

function setProductPhoto(url) {
  productImage = url || '';
  const preview = $('product-photo-preview');
  preview.innerHTML = productImage
    ? `<img src="${escapeHtml(productImage)}" alt="Product photo preview">`
    : '<span class="product-photo__empty">No photo yet</span>';
  $('product-photo-remove').classList.toggle('hidden', !productImage);
}

async function openProductForm(product = null) {
  await loadMenuDefaults();
  productEditing = product;
  const d = product ? productWithDefaults(product) : null;
  const form = $('product-form');
  $('product-error').classList.add('hidden');
  $('product-photo-status').textContent = '';
  $('product-form-title').textContent = product ? `Edit: ${d.name} (${product.sku})` : 'Add New Product';
  $('product-save-btn').textContent = product ? 'Save Changes' : 'Add Product';
  $('product-archive-btn').classList.toggle('hidden', !product);

  $('product-category').innerHTML = menuDefaults.categories
    .map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
  $('product-category').value = d?.category || menuDefaults.categories[0]?.id || '';
  // A product's category is part of its SKU; keep it fixed after creation
  $('product-category').disabled = !!product;
  $('product-name').value = d?.name || '';
  $('product-price').value = d ? Number(d.price).toFixed(2) : '';
  $('product-weekly-qty').value = product ? (Number(product.weeklyQty) || 0) : 0;
  $('product-description').value = d?.description || '';
  $('product-allergens').value = (d?.allergens || ['wheat']).join(', ');
  $('product-available').checked = product ? !!product.available : true;
  $('product-top-seller').checked = !!d?.topSeller;
  $('product-seasonal').checked = !!d?.seasonal;
  setProductPhoto(d?.image || '');

  form.classList.remove('hidden');
  clearDirty();
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('product-name').focus();
}

function closeProductForm() {
  $('product-form').classList.add('hidden');
  productEditing = null;
  clearDirty();
}

/** Resize to fit 1200px and re-encode (WebP when the browser supports it, else JPEG). */
async function prepareProductPhoto(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('That photo format could not be read. Please choose a JPG or PNG.');
  }
  const scale = Math.min(1, PRODUCT_MAX_PHOTO_PX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const toBlob = (type, q) => new Promise(resolve => canvas.toBlob(resolve, type, q));
  let blob = await toBlob('image/webp', 0.82);
  if (!blob || blob.type !== 'image/webp') blob = await toBlob('image/jpeg', 0.85);
  if (!blob) throw new Error('Could not process the photo.');
  return blob;
}

async function uploadProductPhoto(file) {
  const status = $('product-photo-status');
  const errorEl = $('product-error');
  errorEl.classList.add('hidden');
  status.textContent = 'Preparing photo...';
  try {
    if (file.size > 25 * 1024 * 1024) throw new Error('That photo is over 25 MB. Please choose a smaller one.');
    const blob = await prepareProductPhoto(file);
    if (blob.size > MAX_IMAGE_SIZE_BYTES) throw new Error('Photo is still over 5 MB after resizing. Try a different photo.');
    status.textContent = 'Uploading...';
    const baseName = ($('product-name').value.trim() || file.name.replace(/\.[^.]+$/, '') || 'product');
    const prepRes = await authFetch(`${API_BASE}/api/admin/products/upload-url`, {
      method: 'POST',
      body: JSON.stringify({ fileName: baseName, contentType: blob.type, size: blob.size }),
    });
    const prep = await prepRes.json();
    if (!prepRes.ok) throw new Error(prep.message || 'Could not prepare the upload.');
    const putRes = await fetch(prep.uploadUrl, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob });
    if (!putRes.ok) throw new Error('Photo upload failed. Please try again.');
    setProductPhoto(prep.publicUrl);
    markDirty();
    status.textContent = `Uploaded (${Math.round(blob.size / 1024)} KB). Click ${productEditing ? 'Save Changes' : 'Add Product'} to keep it.`;
  } catch (e) {
    status.textContent = '';
    showError(errorEl, e.message);
  } finally {
    $('product-photo-input').value = '';
  }
}

async function saveProductForm(e) {
  e.preventDefault();
  const errorEl = $('product-error');
  errorEl.classList.add('hidden');

  const payload = {
    name: $('product-name').value.trim(),
    price: Number($('product-price').value),
    weeklyQty: parseInt($('product-weekly-qty').value, 10) || 0,
    description: $('product-description').value.trim(),
    allergens: $('product-allergens').value,
    available: $('product-available').checked,
    topSeller: $('product-top-seller').checked,
    seasonal: $('product-seasonal').checked,
    image: productImage,
  };
  if (!productEditing) payload.category = $('product-category').value;

  if (payload.name.length < 2) return showError(errorEl, 'Product name is required.');
  if (!(payload.price >= 0.5)) return showError(errorEl, 'Enter a price of at least $0.50.');

  const btn = $('product-save-btn');
  btn.disabled = true;
  try {
    const isNew = !productEditing;
    if (isNew) payload.currentQty = payload.weeklyQty;
    const res = await authFetch(
      isNew ? `${API_BASE}/api/admin/products` : `${API_BASE}/api/admin/inventory/${encodeURIComponent(productEditing.sku)}`,
      { method: isNew ? 'POST' : 'PUT', body: JSON.stringify(payload) },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to save product.');
    showToast(isNew ? `Added ${data.product.name} (${data.product.sku})` : 'Product saved', 'success', 3500);
    closeProductForm();
    await loadInventory();
  } catch (err) {
    showError(errorEl, err.message);
  } finally {
    btn.disabled = false;
  }
}

async function setProductArchived(sku, archived) {
  const p = inventoryCache.find(x => x.sku === sku);
  const name = p ? productWithDefaults(p).name : sku;
  const msg = archived
    ? `Archive "${name}"?\n\nIt disappears from the menu, home page, and preorder page and can't be ordered. Past orders are not affected. You can restore it later.`
    : `Restore "${name}"? It comes back unavailable. Check "Available" when you're ready to sell it.`;
  if (!confirm(msg)) return;
  try {
    const res = await authFetch(`${API_BASE}/api/admin/inventory/${encodeURIComponent(sku)}`, {
      method: 'PUT',
      body: JSON.stringify(archived ? { archived: true } : { archived: false, available: false }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Failed to update product.');
    showToast(archived ? 'Archived' : 'Restored');
    closeProductForm();
    loadInventory();
  } catch (e) {
    showToast(e.message, 'error', 4000);
  }
}

function initProductCatalog() {
  if (!$('product-form')) return;
  $('product-new-btn').addEventListener('click', () => openProductForm(null));
  $('product-cancel-btn').addEventListener('click', closeProductForm);
  $('product-form').addEventListener('submit', saveProductForm);
  $('product-archive-btn').addEventListener('click', () => productEditing && setProductArchived(productEditing.sku, true));
  $('product-photo-input').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) uploadProductPhoto(file);
  });
  $('product-photo-remove').addEventListener('click', () => {
    setProductPhoto('');
    markDirty();
    $('product-photo-status').textContent = 'Photo removed. Save to apply.';
  });
  $('inventory-show-archived').addEventListener('change', loadInventory);
  $('inventory-list').addEventListener('click', (e) => {
    const edit = e.target.closest('[data-product-edit]');
    if (edit) { openProductForm(inventoryCache.find(p => p.sku === edit.dataset.productEdit)); return; }
    const restore = e.target.closest('[data-product-restore]');
    if (restore) setProductArchived(restore.dataset.productRestore, false);
  });
}
