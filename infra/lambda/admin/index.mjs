/**
 * Admin Lambda — CRUD for skip dates, announcements, news posts, product inventory,
 * and weekly preorder summaries.
 * Also serves the public GET /api/market-config, GET /api/news, and GET /api/inventory endpoints.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, ScanCommand, PutCommand, DeleteCommand, UpdateCommand, GetCommand, BatchWriteCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import {
  getPublicSpecialMarketSummaries,
  getPublicSpecialMarket,
  listSpecialMarkets,
  saveSpecialMarket,
  deleteSpecialMarket,
  listSpecialMarketOrders,
  inventoryKeyForOrderItem,
} from './special-markets.mjs';
import { createProduct, updateProduct, toProductResponse } from './products.mjs';
import { buildContactButtonsHtml, buildContactLinksText } from './confirmation-text.mjs';
import { buildSocialPromptEmail } from './social-prompt.mjs';
import { getAnalytics } from './analytics.mjs';
import { getSales } from './sales.mjs';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const ses = new SESClient({});
const TABLE_NAME = process.env.CONFIG_TABLE;
const ORDERS_TABLE = process.env.ORDERS_TABLE;
const AUDIT_TABLE = process.env.AUDIT_TABLE;
const OWNER_EMAIL = process.env.OWNER_EMAIL || 'allyson.m.roberts@gmail.com';
const FROM_EMAIL = process.env.FROM_EMAIL || 'noreply@kneadandbaketx.com';
const SEND_EMAILS = process.env.SEND_EMAILS !== 'false';
const SITE_BUCKET = process.env.SITE_BUCKET;
const SITE_UPLOAD_PREFIX = process.env.SITE_UPLOAD_PREFIX || 'news-images';
const PRODUCT_UPLOAD_PREFIX = 'product-images';
const MAX_SKIP_DATES = 365;
const MAX_ANNOUNCEMENTS = 50;
const MAX_NEWS_POSTS = 200;
const MAX_NEWS_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_NEWS_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': statusCode === 200 && !body._nocache ? 'public, max-age=60, stale-while-revalidate=120' : 'no-store',
    },
    body: JSON.stringify(body),
  };
}

function sanitize(str, maxLen = 500) {
  if (typeof str !== 'string') return '';
  return str.replace(/[<>]/g, '').trim().slice(0, maxLen);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidDate(dateStr) {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr) && !isNaN(new Date(dateStr + 'T00:00:00').getTime());
}

function isSaturday(dateStr) {
  const d = new Date(dateStr + 'T12:00:00');
  return d.getDay() === 6;
}

function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

function extensionFromContentType(contentType) {
  if (contentType === 'image/jpeg') return 'jpg';
  if (contentType === 'image/png') return 'png';
  if (contentType === 'image/webp') return 'webp';
  if (contentType === 'image/gif') return 'gif';
  return null;
}

function validateEmail(email) {
  return EMAIL_REGEX.test(email);
}

function parseYmdUtc(dateStr) {
  if (!isValidDate(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function toYmdUtc(date) {
  return date.toISOString().slice(0, 10);
}

function addDaysUtc(date, days) {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function getStartOfWeekUtc(date) {
  const day = date.getUTCDay(); // Sunday-based week.
  return addDaysUtc(date, -day);
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function getCustomerKey(order) {
  const nameKey = String(order.name || '').trim().toLowerCase();
  const phoneKey = normalizePhone(order.phone || '');
  const emailKey = String(order.email || '').trim().toLowerCase();
  return `${nameKey}|${phoneKey}|${emailKey}`;
}

function formatOrderCreatedAt(createdAt) {
  if (!createdAt) return '';
  const d = new Date(createdAt);
  if (isNaN(d.getTime())) return String(createdAt);
  return d.toISOString();
}

function buildSummaryEmailShell({ iconEntity, badgeText, heading, intro, bodyHtml }) {
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f6efe5;font-family:Georgia,Arial,sans-serif;color:#2f241c;">
    <div style="padding:24px 12px;">
      <div style="max-width:720px;margin:0 auto;background:#fffdf9;border:1px solid #e7d7c3;border-radius:20px;overflow:hidden;">
        <div style="padding:28px 24px 20px;background:#fff6df;border-bottom:1px solid #ecdcc5;text-align:center;">
          <div style="width:68px;height:68px;line-height:68px;margin:0 auto 12px;border-radius:999px;background:#5c3d2e;color:#fff;font-size:32px;font-weight:700;">${iconEntity}</div>
          <div style="display:inline-block;padding:6px 12px;border-radius:999px;background:#ead7ba;color:#5c3d2e;font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;">${escapeHtml(badgeText)}</div>
          <h1 style="margin:16px 0 8px;font-size:28px;line-height:1.2;color:#3b2a1f;">${escapeHtml(heading)}</h1>
          <p style="margin:0;font-size:16px;line-height:1.6;color:#6e5645;">${escapeHtml(intro)}</p>
        </div>
        <div style="padding:24px;">
          ${bodyHtml}
        </div>
      </div>
    </div>
  </body>
</html>`;
}

// Emails the owner a ready-to-paste Claude/ChatGPT prompt + sample images for
// the Instagram post. Best-effort: never blocks or fails the save.
async function sendSocialPromptEmail(item) {
  if (!SEND_EMAILS || !FROM_EMAIL || !OWNER_EMAIL || item.active === false) return;
  try {
    const { subject, text, html } = buildSocialPromptEmail(item);
    await ses.send(new SendEmailCommand({
      Source: FROM_EMAIL,
      Destination: { ToAddresses: [OWNER_EMAIL] },
      Message: {
        Subject: { Data: subject },
        Body: { Text: { Data: text }, Html: { Data: html } },
      },
    }));
  } catch (e) {
    console.error('Failed to send social prompt email:', e);
  }
}

async function queryByType(type) {
  const result = await ddb.send(new QueryCommand({
    TableName: TABLE_NAME,
    KeyConditionExpression: '#type = :type',
    ExpressionAttributeNames: { '#type': 'type' },
    ExpressionAttributeValues: { ':type': type },
  }));
  return result.Items || [];
}

async function getByTypeAndId(type, id) {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key: { type, id },
  }));
  return result.Item || null;
}

// ── Public endpoint ──
async function handlePublicRead() {
  const [skipItems, announcementItems, specialMarkets] = await Promise.all([
    queryByType('SKIP_DATE'),
    queryByType('ANNOUNCEMENT'),
    getPublicSpecialMarketSummaries().catch((err) => {
      // Never let special-market issues break the core market config
      console.error('Special market summary failed (non-fatal):', err);
      return [];
    }),
  ]);

  const now = new Date().toISOString().slice(0, 10);
  const skipDates = skipItems.map(item => ({
    date: item.id,
    reason: item.reason || '',
  }));

  const announcements = announcementItems
    .filter(a => a.active && a.startDate <= now && a.endDate >= now)
    .map(a => ({
      id: a.id,
      message: a.message,
      title: a.title || '',
      excerpt: a.excerpt || '',
      content: a.content || '',
      level: a.level || 'info',
      startDate: a.startDate,
    }));

  return response(200, { _nocache: true, skipDates, announcements, specialMarkets });
}

// ── Audit Log Helper ──
async function writeAuditLog(action, resourceType, resourceId, data = {}) {
  if (!AUDIT_TABLE) return;
  try {
    const timestamp = new Date().toISOString();
    await ddb.send(new PutCommand({
      TableName: AUDIT_TABLE,
      Item: {
        resourceType,
        auditId: `${timestamp}#${resourceId}`,
        action,        // CREATE | UPDATE | DELETE | RESET | INIT
        resourceId,
        timestamp,
        data,
        ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60, // 90-day retention
      },
    }));
  } catch (err) {
    // Audit failures must not break the primary operation
    console.error('Audit log write failed:', err);
  }
}

// ── Skip Dates CRUD ──
async function listSkipDates() {
  const items = await queryByType('SKIP_DATE');
  return response(200, { _nocache: true, skipDates: items.map(i => ({ date: i.id, reason: i.reason, createdAt: i.createdAt })) });
}

async function createSkipDate(body) {
  const { date, reason } = body;

  if (!date || !isValidDate(date)) {
    return response(400, { message: 'A valid date (YYYY-MM-DD) is required.' });
  }

  if (!isSaturday(date)) {
    return response(400, { message: 'Skip dates must fall on a Saturday.' });
  }

  // Check max count
  const existing = await queryByType('SKIP_DATE');
  if (existing.length >= MAX_SKIP_DATES) {
    return response(400, { message: `Maximum of ${MAX_SKIP_DATES} skip dates reached.` });
  }

  const item = {
    type: 'SKIP_DATE',
    id: date,
    reason: sanitize(reason || '', 200),
    createdAt: new Date().toISOString(),
  };

  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await writeAuditLog('CREATE', 'SKIP_DATE', item.id, { date: item.id, reason: item.reason });
  return response(201, { skipDate: { date: item.id, reason: item.reason } });
}

async function deleteSkipDate(id) {
  await ddb.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { type: 'SKIP_DATE', id },
  }));
  await writeAuditLog('DELETE', 'SKIP_DATE', id, { date: id });
  return response(200, { message: 'Skip date deleted.' });
}

// ── Announcements CRUD ──
async function listAnnouncements() {
  const items = await queryByType('ANNOUNCEMENT');
  return response(200, {
    _nocache: true,
    announcements: items.map(i => ({
      id: i.id,
      title: i.title || '',
      excerpt: i.excerpt || '',
      content: i.content || '',
      message: i.message,
      startDate: i.startDate,
      endDate: i.endDate,
      level: i.level,
      active: i.active,
      createdAt: i.createdAt,
    })),
  });
}

async function createAnnouncement(body) {
  const { message, startDate, endDate, level, active, title, excerpt, content } = body;

  if (!message || typeof message !== 'string' || message.trim().length < 1) {
    return response(400, { message: 'Announcement message is required.' });
  }

  if (!startDate || !isValidDate(startDate) || !endDate || !isValidDate(endDate)) {
    return response(400, { message: 'Valid start and end dates are required.' });
  }

  if (startDate > endDate) {
    return response(400, { message: 'Start date must be before end date.' });
  }

  const existing = await queryByType('ANNOUNCEMENT');
  if (existing.length >= MAX_ANNOUNCEMENTS) {
    return response(400, { message: `Maximum of ${MAX_ANNOUNCEMENTS} announcements reached.` });
  }

  const item = {
    type: 'ANNOUNCEMENT',
    id: randomUUID(),
    title: sanitize(title || '', 200),
    excerpt: sanitize(excerpt || '', 500),
    content: sanitize(content || '', 10000),
    message: sanitize(message, 500),
    startDate,
    endDate,
    level: level === 'warning' ? 'warning' : 'info',
    active: active !== false,
    createdAt: new Date().toISOString(),
  };

  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await writeAuditLog('CREATE', 'ANNOUNCEMENT', item.id, { title: item.title, startDate: item.startDate, endDate: item.endDate, active: item.active });
  await sendSocialPromptEmail(item);
  return response(201, { announcement: item });
}

async function updateAnnouncement(id, body) {
  const existing = await getByTypeAndId('ANNOUNCEMENT', id);
  if (!existing) {
    return response(404, { message: 'Announcement not found.' });
  }

  if (body.startDate !== undefined && !isValidDate(body.startDate)) {
    return response(400, { message: 'Start date must be a valid date (YYYY-MM-DD).' });
  }

  if (body.endDate !== undefined && !isValidDate(body.endDate)) {
    return response(400, { message: 'End date must be a valid date (YYYY-MM-DD).' });
  }

  if (body.message !== undefined && (typeof body.message !== 'string' || body.message.trim().length < 1)) {
    return response(400, { message: 'Announcement message is required.' });
  }

  const nextStartDate = body.startDate !== undefined ? body.startDate : existing.startDate;
  const nextEndDate = body.endDate !== undefined ? body.endDate : existing.endDate;

  if (!nextStartDate || !isValidDate(nextStartDate) || !nextEndDate || !isValidDate(nextEndDate)) {
    return response(400, { message: 'Valid start and end dates are required.' });
  }

  if (nextStartDate > nextEndDate) {
    return response(400, { message: 'Start date must be before end date.' });
  }

  const expNames = {
    '#pkType': 'type',
    '#pkId': 'id',
  };
  const expValues = {};
  const setClauses = [];

  if (body.title !== undefined) {
    setClauses.push('title = :ttl');
    expValues[':ttl'] = sanitize(body.title, 200);
  }
  if (body.excerpt !== undefined) {
    setClauses.push('excerpt = :exc');
    expValues[':exc'] = sanitize(body.excerpt, 500);
  }
  if (body.content !== undefined) {
    setClauses.push('content = :cnt');
    expValues[':cnt'] = sanitize(body.content, 10000);
  }
  if (body.message !== undefined) {
    setClauses.push('#msg = :msg');
    expNames['#msg'] = 'message';
    expValues[':msg'] = sanitize(body.message, 500);
  }
  if (body.startDate !== undefined) {
    setClauses.push('startDate = :sd');
    expValues[':sd'] = body.startDate;
  }
  if (body.endDate !== undefined) {
    setClauses.push('endDate = :ed');
    expValues[':ed'] = body.endDate;
  }
  if (body.level !== undefined) {
    setClauses.push('#lvl = :lvl');
    expNames['#lvl'] = 'level';
    expValues[':lvl'] = body.level === 'warning' ? 'warning' : 'info';
  }
  if (body.active !== undefined) {
    setClauses.push('active = :act');
    expValues[':act'] = !!body.active;
  }

  if (setClauses.length === 0) {
    return response(400, { message: 'No valid fields to update.' });
  }

  try {
    const result = await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { type: 'ANNOUNCEMENT', id },
      UpdateExpression: 'SET ' + setClauses.join(', '),
      ConditionExpression: 'attribute_exists(#pkType) AND attribute_exists(#pkId)',
      ExpressionAttributeNames: expNames,
      ExpressionAttributeValues: expValues,
      ReturnValues: 'ALL_NEW',
    }));
    await writeAuditLog('UPDATE', 'ANNOUNCEMENT', id, { fields: Object.keys(body) });
    return response(200, { announcement: result.Attributes });
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') {
      return response(404, { message: 'Announcement not found.' });
    }
    console.error('Update error:', e);
    return response(500, { message: 'Failed to update announcement.' });
  }
}

async function deleteAnnouncement(id) {
  await ddb.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { type: 'ANNOUNCEMENT', id },
  }));
  await writeAuditLog('DELETE', 'ANNOUNCEMENT', id, { id });
  return response(200, { message: 'Announcement deleted.' });
}

// ── Public news endpoint ──
async function handlePublicNews() {
  const [newsItems, announcementItems] = await Promise.all([
    queryByType('NEWS'),
    queryByType('ANNOUNCEMENT'),
  ]);
  const now = new Date().toISOString().slice(0, 10);

  const newsPosts = newsItems
    .filter(item =>
      item.active &&
      item.startDate <= now &&
      (!item.endDate || item.endDate >= now)
    )
    .map(item => ({
      id: item.id,
      type: 'news',
      title: item.title,
      subtitle: item.subtitle || '',
      excerpt: item.excerpt,
      content: item.content,
      startDate: item.startDate,
      endDate: item.endDate || null,
      slug: item.slug,
      createdAt: item.createdAt,
    }));

  const announcementPosts = announcementItems
    .filter(a =>
      a.active &&
      a.startDate <= now &&
      a.endDate >= now &&
      a.content && a.content.trim()
    )
    .map(a => ({
      id: a.id,
      type: 'announcement',
      title: a.title || 'Announcement',
      subtitle: '',
      excerpt: a.excerpt || a.message || '',
      content: a.content,
      startDate: a.startDate,
      endDate: a.endDate || null,
      slug: '',
      createdAt: a.createdAt,
    }));

  const posts = [...newsPosts, ...announcementPosts]
    .sort((a, b) => b.startDate.localeCompare(a.startDate));

  return response(200, { posts });
}

// ── News Posts CRUD ──
async function listNewsPosts() {
  const items = await queryByType('NEWS');
  return response(200, {
    _nocache: true,
    posts: items.map(i => ({
      id: i.id,
      title: i.title || '',
      subtitle: i.subtitle || '',
      excerpt: i.excerpt || '',
      content: i.content || '',
      startDate: i.startDate,
      endDate: i.endDate || null,
      slug: i.slug || '',
      active: i.active,
      createdAt: i.createdAt,
    })),
  });
}

async function createNewsPost(body) {
  const { title, subtitle, excerpt, content, startDate, endDate, active } = body;

  if (!title || typeof title !== 'string' || title.trim().length < 1) {
    return response(400, { message: 'Title is required.' });
  }

  if (!excerpt || typeof excerpt !== 'string' || excerpt.trim().length < 1) {
    return response(400, { message: 'Excerpt is required.' });
  }

  if (!content || typeof content !== 'string' || content.trim().length < 1) {
    return response(400, { message: 'Content is required.' });
  }

  if (!startDate || !isValidDate(startDate)) {
    return response(400, { message: 'A valid start date (YYYY-MM-DD) is required.' });
  }

  if (endDate && !isValidDate(endDate)) {
    return response(400, { message: 'End date must be a valid date (YYYY-MM-DD).' });
  }

  if (endDate && startDate > endDate) {
    return response(400, { message: 'Start date must be before end date.' });
  }

  const existing = await queryByType('NEWS');
  if (existing.length >= MAX_NEWS_POSTS) {
    return response(400, { message: `Maximum of ${MAX_NEWS_POSTS} news posts reached.` });
  }

  const item = {
    type: 'NEWS',
    id: randomUUID(),
    title: sanitize(title, 200),
    subtitle: sanitize(subtitle || '', 300),
    excerpt: sanitize(excerpt, 500),
    content: sanitize(content, 10000),
    startDate,
    slug: slugify(title),
    active: active !== false,
    createdAt: new Date().toISOString(),
  };

  if (endDate) {
    item.endDate = endDate;
  }

  await ddb.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
  await writeAuditLog('CREATE', 'NEWS', item.id, { title: item.title, startDate: item.startDate, slug: item.slug, active: item.active });
  await sendSocialPromptEmail(item);
  return response(201, { post: item });
}

async function updateNewsPost(id, body) {
  const existing = await getByTypeAndId('NEWS', id);
  if (!existing) {
    return response(404, { message: 'News post not found.' });
  }

  if (body.startDate !== undefined && !isValidDate(body.startDate)) {
    return response(400, { message: 'Start date must be a valid date (YYYY-MM-DD).' });
  }

  if (body.endDate !== undefined && body.endDate !== null && body.endDate !== '' && !isValidDate(body.endDate)) {
    return response(400, { message: 'End date must be a valid date (YYYY-MM-DD).' });
  }

  const nextStartDate = body.startDate !== undefined ? body.startDate : existing.startDate;
  const nextEndDate = body.endDate !== undefined
    ? (body.endDate === null || body.endDate === '' ? null : body.endDate)
    : (existing.endDate || null);

  if (!nextStartDate || !isValidDate(nextStartDate)) {
    return response(400, { message: 'A valid start date (YYYY-MM-DD) is required.' });
  }

  if (nextEndDate && nextStartDate > nextEndDate) {
    return response(400, { message: 'Start date must be before end date.' });
  }

  const expNames = {
    '#pkType': 'type',
    '#pkId': 'id',
  };
  const expValues = {};
  const setClauses = [];

  if (body.title !== undefined) {
    setClauses.push('title = :ttl');
    expValues[':ttl'] = sanitize(body.title, 200);
    setClauses.push('slug = :slg');
    expValues[':slg'] = slugify(body.title);
  }
  if (body.subtitle !== undefined) {
    setClauses.push('subtitle = :sub');
    expValues[':sub'] = sanitize(body.subtitle, 300);
  }
  if (body.excerpt !== undefined) {
    setClauses.push('excerpt = :exc');
    expValues[':exc'] = sanitize(body.excerpt, 500);
  }
  if (body.content !== undefined) {
    setClauses.push('content = :cnt');
    expValues[':cnt'] = sanitize(body.content, 10000);
  }
  if (body.startDate !== undefined) {
    setClauses.push('startDate = :sd');
    expValues[':sd'] = body.startDate;
  }
  if (body.endDate !== undefined) {
    if (body.endDate === null || body.endDate === '') {
      setClauses.push('endDate = :ed');
      expValues[':ed'] = null;
    } else if (isValidDate(body.endDate)) {
      setClauses.push('endDate = :ed');
      expValues[':ed'] = body.endDate;
    }
  }
  if (body.active !== undefined) {
    setClauses.push('active = :act');
    expValues[':act'] = !!body.active;
  }

  if (setClauses.length === 0) {
    return response(400, { message: 'No valid fields to update.' });
  }

  try {
    const result = await ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { type: 'NEWS', id },
      UpdateExpression: 'SET ' + setClauses.join(', '),
      ConditionExpression: 'attribute_exists(#pkType) AND attribute_exists(#pkId)',
      ExpressionAttributeNames: expNames,
      ExpressionAttributeValues: expValues,
      ReturnValues: 'ALL_NEW',
    }));
    await writeAuditLog('UPDATE', 'NEWS', id, { fields: Object.keys(body) });
    return response(200, { post: result.Attributes });
  } catch (e) {
    if (e.name === 'ConditionalCheckFailedException') {
      return response(404, { message: 'News post not found.' });
    }
    console.error('Update error:', e);
    return response(500, { message: 'Failed to update news post.' });
  }
}

async function deleteNewsPost(id) {
  await ddb.send(new DeleteCommand({
    TableName: TABLE_NAME,
    Key: { type: 'NEWS', id },
  }));
  await writeAuditLog('DELETE', 'NEWS', id, { id });
  return response(200, { message: 'News post deleted.' });
}

async function createImageUploadUrl(body, prefix = SITE_UPLOAD_PREFIX) {
  if (!SITE_BUCKET) {
    return response(500, { message: 'Upload bucket is not configured.' });
  }

  const contentType = typeof body.contentType === 'string' ? body.contentType : '';
  const fileName = typeof body.fileName === 'string' ? body.fileName : '';
  const size = Number(body.size);

  if (!ALLOWED_NEWS_IMAGE_TYPES.has(contentType)) {
    return response(400, { message: 'Invalid image type. Allowed: JPG, PNG, WEBP, GIF.' });
  }

  if (!Number.isFinite(size) || size < 1 || size > MAX_NEWS_IMAGE_SIZE_BYTES) {
    return response(400, { message: 'Invalid image size. Max 5 MB.' });
  }

  if (!fileName || fileName.trim().length < 1) {
    return response(400, { message: 'File name is required.' });
  }

  const ext = extensionFromContentType(contentType);
  if (!ext) {
    return response(400, { message: 'Unsupported image type.' });
  }

  const nameWithoutExt = fileName.replace(/\.[^.]+$/, '');
  const safeBaseName = slugify(nameWithoutExt) || 'image';
  const datePrefix = new Date().toISOString().slice(0, 10);
  const key = `${prefix}/${datePrefix}/${randomUUID()}-${safeBaseName}.${ext}`;

  try {
    const putCommand = new PutObjectCommand({
      Bucket: SITE_BUCKET,
      Key: key,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable',
    });

    const uploadUrl = await getSignedUrl(s3, putCommand, { expiresIn: 300 });
    return response(200, {
      uploadUrl,
      publicUrl: `/${key}`,
    });
  } catch (e) {
    console.error('Failed to create upload URL:', e);
    return response(500, { message: 'Failed to prepare image upload.' });
  }
}

// ── Public inventory endpoint ──
async function handlePublicInventory() {
  const items = await queryByType('PRODUCT_INVENTORY');
  const products = items
    .filter(i => !i.archived)
    .map(i => toProductResponse(i));
  return response(200, { products });
}

// ── Product Inventory CRUD ──
async function listProductInventory() {
  const items = await queryByType('PRODUCT_INVENTORY');
  return response(200, {
    _nocache: true,
    products: items.map(i => toProductResponse(i, { admin: true })),
  });
}

async function resetAllInventory() {
  const items = await queryByType('PRODUCT_INVENTORY');
  if (items.length === 0) {
    return response(200, { message: 'No inventory items to reset.', updated: 0 });
  }

  const now = new Date().toISOString();
  // Update each item: set currentQty = weeklyQty
  const updatePromises = items.map(item =>
    ddb.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { type: 'PRODUCT_INVENTORY', id: item.id },
      UpdateExpression: 'SET currentQty = weeklyQty, updatedAt = :now',
      ExpressionAttributeValues: { ':now': now },
    }))
  );

  await Promise.all(updatePromises);
  await writeAuditLog('RESET', 'PRODUCT_INVENTORY', 'ALL', { updated: items.length });
  return response(200, { message: 'Inventory reset to weekly defaults.', updated: items.length });
}

// Menu items to seed inventory from (matches content/menu.json)
const MENU_ITEMS = [
  { sku: 'CL-001', name: 'Classic Plain Sourdough', price: 10.00, category: 'standard-loaves' },
  { sku: 'CL-002', name: 'Classic Plain Sourdough Sandwich Loaf', price: 10.00, category: 'standard-loaves' },
  { sku: 'CL-003', name: 'Jalapeño Cheddar Sourdough', price: 13.00, category: 'standard-loaves' },
  { sku: 'CL-004', name: 'Roasted Garlic, Olive & Rosemary Sourdough', price: 13.00, category: 'standard-loaves' },
  { sku: 'CL-005', name: 'Italian Parmesan Sourdough', price: 13.00, category: 'standard-loaves' },
  { sku: 'CL-006', name: 'Cinnamon Brown Sugar Sourdough', price: 13.00, category: 'standard-loaves' },
  { sku: 'CL-007', name: 'Chocolate Chip Sourdough', price: 13.00, category: 'standard-loaves' },
  { sku: 'SL-001', name: 'Orange Cranberry Walnut Sourdough', price: 13.00, category: 'seasonal-loaves' },
  { sku: 'SL-002', name: 'Lemon Blueberry Sourdough', price: 13.00, category: 'seasonal-loaves' },
  { sku: 'SL-003', name: 'Pumpkin Spice Sourdough', price: 13.00, category: 'seasonal-loaves' },
  { sku: 'NL-001', name: 'Sourdough Focaccia - Cinnamon Brown Sugar(Half Sheet)', price: 15.00, category: 'non-loaf' },
  { sku: 'NL-002', name: 'Sourdough Discard Crackers', price: 7.00, category: 'non-loaf' },
  { sku: 'NL-003', name: 'Sourdough English Muffins (Pack of 6)', price: 5.00, category: 'non-loaf' },
  { sku: 'NL-004', name: 'Sourdough Starter (Jar)', price: 15.00, category: 'non-loaf' },
];

async function initProductInventory() {
  const existing = await queryByType('PRODUCT_INVENTORY');
  const existingSkus = new Set(existing.map(i => i.id));

  const now = new Date().toISOString();
  const toCreate = MENU_ITEMS.filter(m => !existingSkus.has(m.sku));

  if (toCreate.length === 0) {
    return response(200, { message: 'All products already initialized.', created: 0 });
  }

  // Write in batches of 25 (DynamoDB BatchWrite limit)
  for (let i = 0; i < toCreate.length; i += 25) {
    const batch = toCreate.slice(i, i + 25);
    await ddb.send(new BatchWriteCommand({
      RequestItems: {
        [TABLE_NAME]: batch.map(m => ({
          PutRequest: {
            Item: {
              type: 'PRODUCT_INVENTORY',
              id: m.sku,
              name: m.name,
              weeklyQty: 0,
              currentQty: 0,
              price: m.price,
              category: m.category,
              available: false,
              createdAt: now,
              updatedAt: now,
            },
          },
        })),
      },
    }));
  }

  await writeAuditLog('INIT', 'PRODUCT_INVENTORY', 'BATCH', { created: toCreate.length, skus: toCreate.map(m => m.sku) });
  return response(201, { message: `Initialized ${toCreate.length} product(s).`, created: toCreate.length });
}

// ── Router ──
// Weekly preorder summary and email
// Orders with a createdAt between two dates (YYYY-MM-DD strings, inclusive), for the Traffic tab.
// A scan, not the pickup-date index: a pickup can be weeks after the order (skipped weeks, special markets).
async function scanOrdersCreated(fromYmd, toYmd) {
  if (!ORDERS_TABLE) {
    throw new Error('Orders table is not configured.');
  }
  const orders = [];
  let lastEvaluatedKey;
  do {
    const result = await ddb.send(new ScanCommand({
      TableName: ORDERS_TABLE,
      FilterExpression: 'createdAt BETWEEN :from AND :to AND attribute_exists(pickupDate)',
      ProjectionExpression: 'createdAt, #status',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':from': fromYmd, ':to': toYmd },
      ExclusiveStartKey: lastEvaluatedKey,
    }));
    orders.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return orders;
}

const SALES_SCAN_FIELDS = ['orderId', 'pickupDate', 'status', 'orderType', 'paymentStatus', 'squarePaymentId', 'phone', 'email', 'items', 'totalCents', 'pickedUpAt', 'paidAt'];

// For the Sales tab: orders picked up between two dates (YYYY-MM-DD, inclusive), plus any
// order paid online or handed over, whatever its pickup date, so its Square payment is
// never taken for a walk-up.
async function scanOrdersByPickup(fromYmd, toYmd) {
  if (!ORDERS_TABLE) {
    throw new Error('Orders table is not configured.');
  }
  const orders = [];
  let lastEvaluatedKey;
  do {
    const result = await ddb.send(new ScanCommand({
      TableName: ORDERS_TABLE,
      FilterExpression: '#pickupDate BETWEEN :from AND :to OR attribute_exists(#squarePaymentId) OR attribute_exists(#paidAt) OR attribute_exists(#pickedUpAt)',
      // Every name aliased: ITEMS and STATUS are DynamoDB reserved words.
      ProjectionExpression: SALES_SCAN_FIELDS.map(f => `#${f}`).join(', '),
      ExpressionAttributeNames: Object.fromEntries(SALES_SCAN_FIELDS.map(f => [`#${f}`, f])),
      ExpressionAttributeValues: { ':from': fromYmd, ':to': toYmd },
      ExclusiveStartKey: lastEvaluatedKey,
    }));
    orders.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);
  return orders;
}

async function listCatalogNames() {
  const items = await queryByType('PRODUCT_INVENTORY');
  return items.map(i => i.name).filter(Boolean);
}

async function queryOrdersByPickupDate(pickupDate) {
  if (!ORDERS_TABLE) {
    throw new Error('Orders table is not configured.');
  }

  let lastEvaluatedKey = undefined;
  const orders = [];

  do {
    const result = await ddb.send(new QueryCommand({
      TableName: ORDERS_TABLE,
      IndexName: 'by-pickup-date',
      KeyConditionExpression: '#pickupDate = :pickupDate',
      ExpressionAttributeNames: {
        '#pickupDate': 'pickupDate',
      },
      ExpressionAttributeValues: {
        ':pickupDate': pickupDate,
      },
      ExclusiveStartKey: lastEvaluatedKey,
    }));
    orders.push(...(result.Items || []));
    lastEvaluatedKey = result.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return orders;
}

function resolveWeekStartDate(weekStartInput) {
  if (!weekStartInput) {
    const now = new Date();
    return getStartOfWeekUtc(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 12, 0, 0)));
  }

  const parsed = parseYmdUtc(weekStartInput);
  if (!parsed) return null;
  return getStartOfWeekUtc(parsed);
}

function buildPreorderSummary(orders, weekStart, weekEnd) {
  const activeOrders = orders
    .filter(order => String(order.status || 'NEW').toUpperCase() !== 'CANCELLED')
    // Special market orders have their own stock + bake list in the Special Markets tab
    .filter(order => order.orderType !== 'SPECIAL')
    .map(order => {
      const rawItems = Array.isArray(order.items)
        ? order.items.filter(item => item && typeof item.qty === 'number' && item.qty > 0)
        : [];
      const items = rawItems.map(item => ({
        name: sanitize(item.name || '', 200),
        qty: Math.round(item.qty),
      }));
      // Authoritative total (set server-side at order time); fall back to line prices for older orders.
      const totalCents = Number.isFinite(Number(order.totalCents)) && Number(order.totalCents) > 0
        ? Math.round(Number(order.totalCents))
        : Math.round(rawItems.reduce((sum, item) => sum + Number(item.price || 0) * Math.round(item.qty), 0) * 100);

      const totalQty = items.reduce((sum, item) => sum + item.qty, 0);
      const paymentStatus = sanitize(
        order.paymentStatus || (order.paid ? 'PAID' : 'UNPAID'),
        40
      );
      const paymentMethod = sanitize(order.paymentMethod || '', 40);
      const paid = paymentStatus === 'PAID';

      return {
        orderId: sanitize(order.orderId || '', 100),
        name: sanitize(order.name || '', 200),
        phone: sanitize(order.phone || '', 50),
        email: sanitize(order.email || '', 320),
        pickupDate: sanitize(order.pickupDate || '', 20),
        notes: sanitize(order.notes || '', 500),
        status: sanitize(order.status || 'NEW', 40),
        createdAt: formatOrderCreatedAt(order.createdAt),
        paymentStatus,
        paymentMethod,
        paid,
        orderType: sanitize(order.orderType || '', 20),
        specialMarketName: sanitize(order.specialMarketName || '', 200),
        pickupWindow: sanitize(order.pickupWindow || '', 100),
        pickupLocation: sanitize(order.pickupLocation || '', 200),
        textedAt: sanitize(order.textedAt || '', 40),
        pickedUpAt: sanitize(order.pickedUpAt || '', 40),
        items,
        totalQty,
        totalCents,
      };
    });

  activeOrders.sort((a, b) => {
    const pickupCmp = (a.pickupDate || '').localeCompare(b.pickupDate || '');
    if (pickupCmp !== 0) return pickupCmp;
    return (a.createdAt || '').localeCompare(b.createdAt || '');
  });

  const productTotalsMap = new Map();
  const uniqueCustomers = new Set();
  let totalQty = 0;

  for (const order of activeOrders) {
    uniqueCustomers.add(getCustomerKey(order));
    totalQty += order.totalQty;

    for (const item of order.items) {
      productTotalsMap.set(item.name, (productTotalsMap.get(item.name) || 0) + item.qty);
    }
  }

  const productTotals = Array.from(productTotalsMap.entries())
    .map(([name, qty]) => ({ name, qty }))
    .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name));

  return {
    weekStart,
    weekEnd,
    generatedAt: new Date().toISOString(),
    totals: {
      orderCount: activeOrders.length,
      totalQty,
      uniqueCustomers: uniqueCustomers.size,
      productTypeCount: productTotals.length,
    },
    productTotals,
    orders: activeOrders,
  };
}

async function generateWeeklyPreorderSummary(weekStartInput) {
  const weekStartDate = resolveWeekStartDate(weekStartInput);
  if (!weekStartDate) return null;

  const weekStart = toYmdUtc(weekStartDate);
  const weekEnd = toYmdUtc(addDaysUtc(weekStartDate, 6));
  const pickupDates = Array.from({ length: 7 }, (_, idx) => toYmdUtc(addDaysUtc(weekStartDate, idx)));

  const ordersByDay = await Promise.all(pickupDates.map(queryOrdersByPickupDate));
  return buildPreorderSummary(ordersByDay.flat(), weekStart, weekEnd);
}

function buildPreorderSummaryEmailText(summary) {
  const buckets = groupPreorderSummaryOrders(summary.orders);
  const lines = [
    'Knead & Bake TX - Weekly Preorder Summary',
    `Week: ${summary.weekStart} to ${summary.weekEnd}`,
    `Generated: ${summary.generatedAt}`,
    '',
    'Totals',
    `- Orders: ${summary.totals.orderCount}`,
    `- Total Quantity: ${summary.totals.totalQty}`,
    `- Unique Customers: ${summary.totals.uniqueCustomers}`,
    `- Product Types Ordered: ${summary.totals.productTypeCount}`,
    '',
    'Payment Breakdown',
    `- Paid Online: ${buckets.paidOnline.length}`,
    `- Marked Paid: ${buckets.markedPaid.length}`,
    `- Payment Due at Pickup: ${buckets.unpaidPickup.length}`,
    '',
    'Loaf/Product Totals',
  ];

  if (summary.productTotals.length === 0) {
    lines.push('- No products ordered.');
  } else {
    summary.productTotals.forEach((product) => {
      lines.push(`- ${product.name}: ${product.qty}`);
    });
  }

  appendPreorderSummarySectionText(lines, 'Paid Online', buckets.paidOnline, 'Already paid with card online.');
  appendPreorderSummarySectionText(lines, 'Marked Paid', buckets.markedPaid, 'Recorded as paid manually.');
  appendPreorderSummarySectionText(lines, 'Payment Due at Pickup', buckets.unpaidPickup, 'Collect payment at pickup.');

  return lines.join('\n');
}

function groupPreorderSummaryOrders(orders = []) {
  const buckets = {
    paidOnline: [],
    markedPaid: [],
    unpaidPickup: [],
  };

  orders.forEach((order) => {
    const paymentStatus = String(order.paymentStatus || (order.paid ? 'PAID' : 'UNPAID')).toUpperCase();
    const paymentMethod = String(order.paymentMethod || '').toUpperCase();

    if (paymentStatus === 'PAID' && paymentMethod === 'SQUARE') {
      buckets.paidOnline.push(order);
      return;
    }

    if (paymentStatus === 'PAID') {
      buckets.markedPaid.push(order);
      return;
    }

    buckets.unpaidPickup.push(order);
  });

  return buckets;
}

function appendPreorderSummarySectionText(lines, title, orders, description) {
  lines.push('', `${title} (${orders.length})`, description);

  if (!orders.length) {
    lines.push('- None');
    return;
  }

  orders.forEach((order, idx) => {
    const itemsText = Array.isArray(order.items) && order.items.length
      ? order.items.map((item) => `${item.qty}x ${item.name}`).join(', ')
      : '-';

    lines.push(
      '',
      `${idx + 1}. ${order.name || 'Customer'} (${order.orderId || 'No ID'})`,
      `   Pickup: ${order.pickupDate || '-'}`,
      `   Phone: ${order.phone || '-'}`,
      `   Email: ${order.email || 'Not provided'}`,
      `   Created: ${order.createdAt || '-'}`,
      `   Items: ${itemsText}`,
      `   Notes: ${order.notes || 'None'}`
    );
    const contact = buildContactLinksText(order, { email: false });
    if (contact) lines.push(`   ${contact}`);
  });
}

function buildPreorderSummaryMetricCards(summary, buckets) {
  const cards = [
    { label: 'Orders', value: summary.totals.orderCount },
    { label: 'Total Loaves', value: summary.totals.totalQty },
    { label: 'Paid Online', value: buckets.paidOnline.length },
    { label: 'Due at Pickup', value: buckets.unpaidPickup.length },
  ];

  return `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin:0 0 24px;">
    ${cards.map((card) => `
      <div style="padding:16px;border:1px solid #eadbc8;border-radius:16px;background:#fcf7ef;">
        <div style="margin:0 0 6px;font-size:12px;letter-spacing:0.06em;text-transform:uppercase;color:#8a6b57;font-weight:700;">${escapeHtml(card.label)}</div>
        <div style="font-size:28px;line-height:1.1;color:#3b2a1f;font-weight:700;">${escapeHtml(String(card.value))}</div>
      </div>
    `).join('')}
  </div>`;
}

function buildPreorderSummaryProductTotalsHtml(summary) {
  if (!summary.productTotals.length) {
    return '<p style="margin:0;font-size:15px;line-height:1.6;color:#6e5645;">No products ordered for this window.</p>';
  }

  return `<table role="presentation" style="width:100%;border-collapse:collapse;">
    ${summary.productTotals.map((product) => `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #f0e4d5;">${escapeHtml(product.name)}</td>
        <td style="padding:10px 0;border-bottom:1px solid #f0e4d5;text-align:right;font-weight:700;">${escapeHtml(String(product.qty))}</td>
      </tr>
    `).join('')}
  </table>`;
}

function buildPreorderSummaryOrderCardHtml(order) {
  const itemsHtml = Array.isArray(order.items) && order.items.length
    ? `<ul style="margin:0;padding-left:18px;color:#5e4a3d;font-size:14px;line-height:1.6;">
        ${order.items.map((item) => `<li>${escapeHtml(`${item.qty}x ${item.name}`)}</li>`).join('')}
      </ul>`
    : '<p style="margin:0;font-size:14px;line-height:1.6;color:#6e5645;">No items listed.</p>';

  return `<div style="margin:0 0 14px;padding:16px;border-radius:16px;background:#fffdf9;border:1px solid #eadbc8;">
    <p style="margin:0 0 8px;font-size:16px;line-height:1.5;color:#3b2a1f;"><strong>${escapeHtml(order.name || 'Customer')}</strong> <span style="color:#8a6b57;">#${escapeHtml((order.orderId || '').slice(0, 8) || 'No ID')}</span></p>
    <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:#5e4a3d;"><strong>Pickup:</strong> ${escapeHtml(order.pickupDate || '-')}</p>
    <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:#5e4a3d;"><strong>Phone:</strong> ${escapeHtml(order.phone || '-')}</p>
    <p style="margin:0 0 6px;font-size:14px;line-height:1.6;color:#5e4a3d;"><strong>Email:</strong> ${escapeHtml(order.email || 'Not provided')}</p>
    <p style="margin:0 0 10px;font-size:14px;line-height:1.6;color:#5e4a3d;"><strong>Created:</strong> ${escapeHtml(order.createdAt || '-')}</p>
    ${itemsHtml}
    <p style="margin:10px 0 0;font-size:14px;line-height:1.6;color:#5e4a3d;"><strong>Notes:</strong> ${escapeHtml(order.notes || 'None')}</p>
    ${buildContactButtonsHtml(order, { size: 'sm' })}
  </div>`;
}

function buildPreorderSummarySectionHtml(title, description, orders, accentColor) {
  return `<div style="margin:0 0 24px;">
    <div style="margin:0 0 12px;padding:14px 16px;border-radius:16px;background:#fcf7ef;border-left:4px solid ${accentColor};">
      <p style="margin:0 0 4px;font-size:18px;line-height:1.4;color:#3b2a1f;font-weight:700;">${escapeHtml(title)} (${escapeHtml(String(orders.length))})</p>
      <p style="margin:0;font-size:14px;line-height:1.6;color:#6e5645;">${escapeHtml(description)}</p>
    </div>
    ${orders.length
      ? orders.map((order) => buildPreorderSummaryOrderCardHtml(order)).join('')
      : '<p style="margin:0;font-size:14px;line-height:1.6;color:#6e5645;">No orders in this section.</p>'}
  </div>`;
}

function buildPreorderSummaryEmailHtml(summary) {
  const buckets = groupPreorderSummaryOrders(summary.orders);

  return buildSummaryEmailShell({
    iconEntity: '&#128203;',
    badgeText: 'Preorder Summary',
    heading: `Weekly Report: ${summary.weekStart} to ${summary.weekEnd}`,
    intro: 'Your preorder report is grouped by payment status so market prep is easier to scan.',
    bodyHtml: `
<p style="margin:0 0 18px;font-size:15px;line-height:1.7;color:#5e4a3d;">Generated at ${escapeHtml(summary.generatedAt)}.</p>
${buildPreorderSummaryMetricCards(summary, buckets)}
<div style="margin:0 0 24px;padding:18px;border-radius:18px;background:#fff8ed;border:1px solid #eadbc8;">
  <p style="margin:0 0 12px;font-size:18px;line-height:1.4;color:#3b2a1f;font-weight:700;">Loaf / Product Totals</p>
  ${buildPreorderSummaryProductTotalsHtml(summary)}
</div>
${buildPreorderSummarySectionHtml('Paid Online', 'These orders were already paid by card online.', buckets.paidOnline, '#2e8b57')}
${buildPreorderSummarySectionHtml('Marked Paid', 'These orders were recorded as paid manually.', buckets.markedPaid, '#8a5a44')}
${buildPreorderSummarySectionHtml('Payment Due at Pickup', 'These orders still need payment collected at pickup.', buckets.unpaidPickup, '#c97a2b')}`,
  });
}

async function getPreorderSummary(weekStartInput) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }

  if (weekStartInput && !isValidDate(weekStartInput)) {
    return response(400, { message: 'A valid weekStart date (YYYY-MM-DD) is required.' });
  }

  try {
    const summary = await generateWeeklyPreorderSummary(weekStartInput);
    if (!summary) {
      return response(400, { message: 'A valid weekStart date (YYYY-MM-DD) is required.' });
    }
    return response(200, { _nocache: true, summary });
  } catch (e) {
    console.error('Failed to load preorder summary:', e);
    return response(500, { message: 'Failed to load preorder summary.' });
  }
}

async function emailPreorderSummary(body) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }

  if (!SEND_EMAILS) {
    return response(503, { message: 'Email sending is currently disabled.' });
  }

  const weekStartInput = typeof body.weekStart === 'string' ? body.weekStart : '';
  if (weekStartInput && !isValidDate(weekStartInput)) {
    return response(400, { message: 'A valid weekStart date (YYYY-MM-DD) is required.' });
  }

  const requestedRecipient = sanitize(body.toEmail || '', 320).toLowerCase();
  if (requestedRecipient && !validateEmail(requestedRecipient)) {
    return response(400, { message: 'Please enter a valid email address.' });
  }

  const recipient = requestedRecipient || OWNER_EMAIL;
  if (!recipient || !validateEmail(recipient)) {
    return response(400, { message: 'A valid destination email address is required.' });
  }

  if (!FROM_EMAIL) {
    return response(500, { message: 'Sender email is not configured.' });
  }

  try {
    const summary = await generateWeeklyPreorderSummary(weekStartInput);
    if (!summary) {
      return response(400, { message: 'A valid weekStart date (YYYY-MM-DD) is required.' });
    }

    await ses.send(new SendEmailCommand({
      Source: FROM_EMAIL,
      Destination: { ToAddresses: [recipient] },
      Message: {
        Subject: {
          Data: `Preorder Summary: ${summary.weekStart} to ${summary.weekEnd}`,
        },
        Body: {
          Text: { Data: buildPreorderSummaryEmailText(summary) },
          Html: { Data: buildPreorderSummaryEmailHtml(summary) },
        },
      },
    }));

    return response(200, {
      message: `Summary email sent to ${recipient}.`,
      recipient,
      weekStart: summary.weekStart,
      weekEnd: summary.weekEnd,
    });
  } catch (e) {
    console.error('Failed to email preorder summary:', e);
    return response(500, { message: 'Failed to email preorder summary.' });
  }
}

// ── Toggle Payment Status ──
// Supports both new paymentStatus field and legacy paid boolean for backward compat.
async function togglePaymentStatus(orderId, body = {}) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }
  if (!orderId || typeof orderId !== 'string') {
    return response(400, { message: 'A valid orderId is required.' });
  }

  const paid = body.paid === true;
  const now = new Date().toISOString();

  const updateExpr = paid
    ? 'SET paid = :paid, paidAt = :now, paymentStatus = :ps, paymentMethod = :pm'
    : 'SET paid = :paid, paymentStatus = :ps REMOVE paidAt, paymentMethod';
  const exprValues = paid
    ? { ':paid': true, ':now': now, ':ps': 'PAID', ':pm': 'MANUAL' }
    : { ':paid': false, ':ps': 'UNPAID' };

  try {
    await ddb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: { orderId },
      UpdateExpression: updateExpr,
      ExpressionAttributeValues: exprValues,
      ConditionExpression: 'attribute_exists(orderId)',
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') {
      return response(404, { message: 'Order not found.' });
    }
    console.error('Failed to update payment status:', err);
    return response(500, { message: 'Failed to update payment status.' });
  }

  await writeAuditLog('UPDATE', 'ORDER', orderId, { paid, paymentStatus: paid ? 'PAID' : 'UNPAID' });
  return response(200, { message: paid ? 'Order marked as paid.' : 'Order marked as unpaid.', orderId, paid });
}

// ── Mark Order Texted ──
// Records that a confirmation text went out (tap-to-text from Allyson's phone).
async function setOrderTexted(orderId, body = {}) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }
  if (!orderId || typeof orderId !== 'string') {
    return response(400, { message: 'A valid orderId is required.' });
  }

  const texted = body.texted !== false;
  const textedAt = texted ? new Date().toISOString() : null;

  try {
    await ddb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: { orderId },
      UpdateExpression: texted ? 'SET textedAt = :now' : 'REMOVE textedAt',
      ...(texted ? { ExpressionAttributeValues: { ':now': textedAt } } : {}),
      ConditionExpression: 'attribute_exists(orderId)',
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') {
      return response(404, { message: 'Order not found.' });
    }
    console.error('Failed to update texted status:', err);
    return response(500, { message: 'Failed to update texted status.' });
  }

  await writeAuditLog('UPDATE', 'ORDER', orderId, { textedAt });
  return response(200, { message: texted ? 'Marked as texted.' : 'Texted mark cleared.', orderId, textedAt });
}

// ── Market Handoff (Pickups tab) ──
// Builds one UpdateItem that sets or clears pickedUpAt and, when body.paid is a boolean,
// updates payment the same way togglePaymentStatus does.
function buildHandoffUpdate(body = {}, now = new Date().toISOString()) {
  const pickedUp = body.pickedUp === true;
  const sets = [];
  const removes = [];
  const values = {};

  if (pickedUp) {
    sets.push('pickedUpAt = :now');
    values[':now'] = now;
  } else {
    removes.push('pickedUpAt');
  }

  if (typeof body.paid === 'boolean') {
    if (body.paid) {
      sets.push('paid = :paid', 'paidAt = :now', 'paymentStatus = :ps', 'paymentMethod = :pm');
      Object.assign(values, { ':paid': true, ':now': now, ':ps': 'PAID', ':pm': 'MANUAL' });
    } else {
      sets.push('paid = :paid', 'paymentStatus = :ps');
      removes.push('paidAt', 'paymentMethod');
      Object.assign(values, { ':paid': false, ':ps': 'UNPAID' });
    }
  }

  const updateExpression = [
    sets.length ? `SET ${sets.join(', ')}` : '',
    removes.length ? `REMOVE ${removes.join(', ')}` : '',
  ].filter(Boolean).join(' ');

  return { updateExpression, values, pickedUpAt: pickedUp ? now : '' };
}

async function updateOrderHandoff(orderId, body = {}) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }
  if (!orderId || typeof orderId !== 'string') {
    return response(400, { message: 'A valid orderId is required.' });
  }

  const { updateExpression, values, pickedUpAt } = buildHandoffUpdate(body);
  const paidChange = typeof body.paid === 'boolean' ? { paid: body.paid } : {};

  try {
    await ddb.send(new UpdateCommand({
      TableName: ORDERS_TABLE,
      Key: { orderId },
      UpdateExpression: updateExpression,
      ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
      ConditionExpression: 'attribute_exists(orderId)',
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') {
      return response(404, { message: 'Order not found.' });
    }
    console.error('Failed to update pickup status:', err);
    return response(500, { message: 'Failed to update pickup status.' });
  }

  await writeAuditLog('UPDATE', 'ORDER', orderId, { pickedUpAt: pickedUpAt || null, ...paidChange });
  return response(200, {
    message: pickedUpAt ? 'Marked as picked up.' : 'Pickup cleared.',
    orderId,
    pickedUpAt,
    ...paidChange,
  });
}

// ── Reject / Cancel Order ──
async function rejectOrder(orderId, body = {}) {
  if (!ORDERS_TABLE) {
    return response(500, { message: 'Orders table is not configured.' });
  }

  if (!orderId || typeof orderId !== 'string') {
    return response(400, { message: 'A valid orderId is required.' });
  }

  // Fetch the order
  const result = await ddb.send(new GetCommand({
    TableName: ORDERS_TABLE,
    Key: { orderId },
  }));

  const order = result.Item;
  if (!order) {
    return response(404, { message: 'Order not found.' });
  }

  if (String(order.status || '').toUpperCase() === 'CANCELLED') {
    return response(200, { message: 'Order is already cancelled.', orderId });
  }

  const now = new Date().toISOString();
  const rejectReason = typeof body.reason === 'string' ? body.reason.trim() : '';

  const updateExpr = rejectReason
    ? 'SET #status = :cancelled, cancelledAt = :now, rejectReason = :reason'
    : 'SET #status = :cancelled, cancelledAt = :now';
  const exprValues = {
    ':cancelled': 'CANCELLED',
    ':now': now,
  };
  if (rejectReason) exprValues[':reason'] = rejectReason;

  const transactItems = [
    {
      Update: {
        TableName: ORDERS_TABLE,
        Key: { orderId },
        UpdateExpression: updateExpr,
        ConditionExpression: 'attribute_not_exists(#status) OR #status <> :cancelled',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: exprValues,
      },
    },
  ];

  // Restore inventory for each item
  if (TABLE_NAME && Array.isArray(order.items)) {
    for (const item of order.items) {
      const qty = Math.round(Number(item?.qty));
      if (item?.sku && Number.isFinite(qty) && qty > 0) {
        transactItems.push({
          Update: {
            TableName: TABLE_NAME,
            Key: inventoryKeyForOrderItem(order, item.sku),
            UpdateExpression: 'SET currentQty = if_not_exists(currentQty, :zero) + :qty, updatedAt = :now',
            ExpressionAttributeValues: {
              ':zero': 0,
              ':qty': qty,
              ':now': now,
            },
          },
        });
      }
    }
  }

  try {
    await ddb.send(new TransactWriteCommand({ TransactItems: transactItems }));
    await writeAuditLog('DELETE', 'ORDER', orderId, { reason: rejectReason || null, itemsRestored: order.items?.length ?? 0 });
  } catch (err) {
    if (err.name === 'TransactionCanceledException') {
      return response(409, { message: 'Order was already cancelled or inventory conflict.' });
    }
    console.error('Failed to reject order:', err);
    return response(500, { message: 'Failed to reject order.' });
  }

  // Send cancellation email to customer if they provided an email
  if (SEND_EMAILS && order.email && EMAIL_REGEX.test(order.email)) {
    try {
      const itemsList = (order.items || [])
        .map(i => `  - ${i.qty}x ${i.name}`)
        .join('\n');

      await ses.send(new SendEmailCommand({
        Source: FROM_EMAIL,
        Destination: { ToAddresses: [order.email] },
        Message: {
          Subject: { Data: 'Knead & Bake TX - Order Cancelled' },
          Body: {
            Text: {
              Data: [
                `Hi ${order.name || 'there'},`,
                '',
                'Your preorder with Knead & Bake TX has been cancelled.',
                ...(rejectReason ? ['', `Reason: ${rejectReason}`] : []),
                ...(order.orderType === 'SPECIAL' && order.paymentStatus === 'PAID'
                  ? ['', 'Your card payment will be refunded to the original card within 5-10 business days.']
                  : []),
                '',
                'Order details:',
                itemsList,
                `Pickup date: ${order.pickupDate || 'N/A'}`,
                '',
                'If you believe this was a mistake, please contact us to place a new order.',
                '',
                'Thank you,',
                'Knead & Bake TX',
              ].join('\n'),
            },
          },
        },
      }));
    } catch (emailErr) {
      console.error('Failed to send cancellation email:', emailErr);
      // Don't fail the rejection if email fails
    }
  }

  return response(200, { message: 'Order cancelled successfully.', orderId });
}

export async function handler(event) {
  // EventBridge scheduled invocation — auto-reset inventory every Saturday at 9:01 AM
  if (event.source === 'aws.events') {
    console.log('Scheduled inventory reset triggered by EventBridge');
    const result = await resetAllInventory();
    console.log('Inventory reset result:', JSON.stringify(result));
    return result;
  }

  const method = event.requestContext?.http?.method;
  const path = event.rawPath;

  // Public endpoints
  if (method === 'GET' && path === '/api/market-config') {
    return handlePublicRead();
  }

  if (method === 'GET' && path === '/api/news') {
    return handlePublicNews();
  }

  if (method === 'GET' && path === '/api/inventory') {
    return handlePublicInventory();
  }

  if (method === 'GET' && path.startsWith('/api/special-markets/')) {
    return getPublicSpecialMarket(decodeURIComponent(path.split('/').pop()), response);
  }

  // Admin endpoints — auth is handled by the Lambda authorizer at API Gateway level
  if (event.body && event.body.length > 5 * 1024 * 1024) {
    return response(413, { message: 'Request body too large.' });
  }

  let body = {};
  if (event.body) {
    try {
      body = JSON.parse(event.body);
    } catch {
      return response(400, { message: 'Invalid JSON' });
    }
  }

  // Skip dates
  if (path === '/api/admin/skip-dates') {
    if (method === 'GET') return listSkipDates();
    if (method === 'POST') return createSkipDate(body);
  }

  if (path.startsWith('/api/admin/skip-dates/') && method === 'DELETE') {
    const id = decodeURIComponent(path.split('/').pop());
    return deleteSkipDate(id);
  }

  // Announcements
  if (path === '/api/admin/announcements') {
    if (method === 'GET') return listAnnouncements();
    if (method === 'POST') return createAnnouncement(body);
  }

  if (path.startsWith('/api/admin/announcements/')) {
    const id = decodeURIComponent(path.split('/').pop());
    if (method === 'PUT') return updateAnnouncement(id, body);
    if (method === 'DELETE') return deleteAnnouncement(id);
  }

  // News posts
  if (path === '/api/admin/news/upload-url' && method === 'POST') {
    return createImageUploadUrl(body);
  }

  if (path === '/api/admin/news') {
    if (method === 'GET') return listNewsPosts();
    if (method === 'POST') return createNewsPost(body);
  }

  if (path.startsWith('/api/admin/news/')) {
    const id = decodeURIComponent(path.split('/').pop());
    if (method === 'PUT') return updateNewsPost(id, body);
    if (method === 'DELETE') return deleteNewsPost(id);
  }

  // Special markets
  if (path === '/api/admin/special-markets') {
    if (method === 'GET') return listSpecialMarkets(response);
    if (method === 'POST') return saveSpecialMarket(null, body, { response, writeAuditLog });
  }

  if (path.startsWith('/api/admin/special-markets/')) {
    const segments = path.split('/');
    if (path.endsWith('/orders') && method === 'GET') {
      return listSpecialMarketOrders(decodeURIComponent(segments[segments.length - 2]), response);
    }
    const id = decodeURIComponent(segments.pop());
    if (method === 'PUT') return saveSpecialMarket(id, body, { response, writeAuditLog });
    if (method === 'DELETE') return deleteSpecialMarket(id, { response, writeAuditLog });
  }

  // Toggle payment status. Market-mode pickups (body.pickedUp) ride on this route too,
  // so the Pickups tab needs no new API route or IAM permission.
  if (path.startsWith('/api/admin/orders/') && path.endsWith('/pay') && method === 'POST') {
    const segments = path.split('/');
    const orderId = decodeURIComponent(segments[segments.length - 2]);
    if (typeof body?.pickedUp === 'boolean') return updateOrderHandoff(orderId, body);
    return togglePaymentStatus(orderId, body);
  }

  // Mark confirmation texted
  if (path.startsWith('/api/admin/orders/') && path.endsWith('/texted') && method === 'POST') {
    const segments = path.split('/');
    const orderId = decodeURIComponent(segments[segments.length - 2]);
    return setOrderTexted(orderId, body);
  }

  // Reject order
  if (path.startsWith('/api/admin/orders/') && path.endsWith('/reject') && method === 'POST') {
    const segments = path.split('/');
    const orderId = decodeURIComponent(segments[segments.length - 2]);
    return rejectOrder(orderId, body);
  }

  // Preorder summary
  // Preorders + Square sales for the Sales tab
  if (path === '/api/admin/sales' && method === 'GET') {
    return getSales(event.queryStringParameters || {}, { response, scanOrdersByPickup, listCatalogNames });
  }

  // Google Analytics for the Traffic tab
  if (path === '/api/admin/analytics' && method === 'GET') {
    return getAnalytics(event.queryStringParameters || {}, { response, scanOrdersCreated });
  }

  if (path === '/api/admin/preorders/summary' && method === 'GET') {
    const weekStart = event.queryStringParameters?.weekStart || '';
    return getPreorderSummary(weekStart);
  }

  if (path === '/api/admin/preorders/email-summary' && method === 'POST') {
    return emailPreorderSummary(body);
  }

  // Product inventory
  if (path === '/api/admin/inventory') {
    if (method === 'GET') return listProductInventory();
    if (method === 'POST') return initProductInventory();
  }

  if (path === '/api/admin/inventory/reset' && method === 'POST') {
    return resetAllInventory();
  }

  if (path.startsWith('/api/admin/inventory/') && !path.includes('/reset')) {
    const sku = decodeURIComponent(path.split('/').pop());
    if (method === 'PUT') return updateProduct(sku, body, { response, writeAuditLog });
  }

  // Product catalog (create new products + photo uploads)
  if (path === '/api/admin/products' && method === 'POST') {
    return createProduct(body, { response, writeAuditLog });
  }

  if (path === '/api/admin/products/upload-url' && method === 'POST') {
    return createImageUploadUrl(body, PRODUCT_UPLOAD_PREFIX);
  }

  return response(404, { message: 'Not found' });
}
