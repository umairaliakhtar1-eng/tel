// Learn approved answers from old human conversations.
//
// This does NOT train a model. It mines Q&A pairs from past chats and stores
// them as *suggestions*. The owner reviews each suggestion in the dashboard
// before it becomes a live FAQ, so outdated prices, wrong policies or personal
// details from an old chat can never silently reach a customer.
//
// Only human agent replies are used. AI replies, internal notes, deleted
// messages and pure greetings/acknowledgements are ignored.

const db = require('../db');

const ACK_RE = /^(ok|okay|okayy|okk|thanks|thank you|thanks a lot|thx|shukriya|shukria|theek|theek hai|thik|thik hai|ji|jee|han|haan|yes|yeah|no|nahi|nhi|acha|accha|great|good|nice|perfect|done|salam|salaam|hello|hi|hey|good morning|good afternoon|good evening|good night)[\s!.,?'"]*$/i;
const GREETING_RE = /^(hi|hello|hey|salam|asalam|assalam|assalamu alaikum|assalam o alaikum|asalam o alaikum|salam alaikum|good morning|good afternoon|good evening)( there)?[\s!.,?'"]*$/i;
const PLACEHOLDER_RE = /^\[[^\]]*\]$/;
const EMOJI_ONLY_RE = /^[^\p{L}\p{N}]+$/u;

const PII_PATTERNS = [
  /[\w.+-]+@[\w-]+\.[\w.-]+/i,
  /\b\d{5}-?\d{7}-?\d\b/, // CNIC / ID card
  /\b(?:\d[ -]?){13,19}\b/, // card-like long number
  /(?:\+?\d[\d\s\-()]{8,}\d)/, // phone-like number
];

const MAX_QUESTION_CHARS = 1000;
const MAX_ANSWER_CHARS = 4000;
const MAX_PAIR_GAP_SECONDS = 72 * 60 * 60; // 3 days between question and reply

function normalize(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function isNoise(text) {
  const clean = String(text || '').trim();
  if (!clean || clean.length < 2) return true;
  if (PLACEHOLDER_RE.test(clean)) return true;
  if (clean.startsWith('/')) return true; // bot command like /start
  if (EMOJI_ONLY_RE.test(clean)) return true;
  if (ACK_RE.test(clean) || GREETING_RE.test(clean)) return true;
  return false;
}

function hasPii(text) {
  const clean = String(text || '');
  return PII_PATTERNS.some((pattern) => pattern.test(clean));
}

function isUsablePair(question, answer) {
  const q = String(question || '').trim();
  const a = String(answer || '').trim();
  if (q.length < 3 || q.length > MAX_QUESTION_CHARS) return false;
  if (a.length < 2 || a.length > MAX_ANSWER_CHARS) return false;
  if (isNoise(q) || isNoise(a)) return false;
  // A reply that is only a link or only punctuation carries no approved answer.
  if (EMOJI_ONLY_RE.test(a)) return false;
  return true;
}

// Walk each conversation in id order. When a customer message arrives, remember
// it; when a human agent replies, pair the two and clear it. A reply with no
// preceding question, or one that comes days later, is skipped.
function extractPairs(messages) {
  const pairs = [];
  let currentConversation = null;
  let lastInbound = null;

  for (const message of messages) {
    if (message.conversation_id !== currentConversation) {
      currentConversation = message.conversation_id;
      lastInbound = null;
    }

    const body = String(message.body || '').trim();
    if (!body) continue;

    if (message.direction === 'inbound') {
      if (message.sender === 'ai') continue;
      if (!isNoise(body)) {
        lastInbound = {
          body,
          created_at: Number(message.created_at) || 0,
          channel: message.channel || null,
        };
      }
      continue;
    }

    if (message.direction !== 'outbound') continue;
    // Notes and AI replies are not human-approved answers.
    if (message.sender === 'note' || message.sender === 'ai') continue;
    if (!lastInbound) continue;

    const gap = (Number(message.created_at) || 0) - lastInbound.created_at;
    const withinWindow = gap >= 0 && gap <= MAX_PAIR_GAP_SECONDS;
    if (withinWindow && isUsablePair(lastInbound.body, body)) {
      pairs.push({
        question: lastInbound.body,
        answer: body,
        channel: message.channel || lastInbound.channel || null,
      });
    }
    lastInbound = null;
  }

  return pairs;
}

// 1) collapse identical questions, taking the most common answer
// 2) merge different customer questions that received the same answer, so one
//    suggestion carries the other phrasings as aliases
function clusterPairs(pairs) {
  const byQuestion = new Map();

  for (const pair of pairs) {
    const questionNorm = normalize(pair.question);
    if (!questionNorm) continue;

    let entry = byQuestion.get(questionNorm);
    if (!entry) {
      entry = {
        question: String(pair.question).trim(),
        occurrences: 0,
        answers: new Map(),
        variants: new Set(),
        channels: new Set(),
      };
      byQuestion.set(questionNorm, entry);
    }

    entry.occurrences += 1;
    entry.variants.add(String(pair.question).trim());
    if (pair.channel) entry.channels.add(pair.channel);

    const answerNorm = normalize(pair.answer);
    const answerEntry = entry.answers.get(answerNorm) || {
      answer: String(pair.answer).trim(),
      count: 0,
    };
    answerEntry.count += 1;
    entry.answers.set(answerNorm, answerEntry);
  }

  const perQuestion = [];
  for (const entry of byQuestion.values()) {
    const bestAnswer = [...entry.answers.values()].sort((a, b) => b.count - a.count)[0];
    perQuestion.push({
      question: entry.question,
      answer: bestAnswer.answer,
      weight: entry.occurrences,
      variants: [...entry.variants],
      channels: [...entry.channels],
    });
  }

  const byAnswer = new Map();
  for (const row of perQuestion) {
    const answerNorm = normalize(row.answer);
    const group = byAnswer.get(answerNorm) || { answer: row.answer, rows: [] };
    group.rows.push(row);
    byAnswer.set(answerNorm, group);
  }

  const clusters = [];
  for (const group of byAnswer.values()) {
    group.rows.sort((a, b) => b.weight - a.weight || a.question.length - b.question.length);
    const primary = group.rows[0];
    const variants = new Set();
    const channels = new Set();
    let sampleCount = 0;

    for (const row of group.rows) {
      sampleCount += row.weight;
      for (const variant of row.variants) {
        if (normalize(variant) !== normalize(primary.question)) variants.add(variant);
      }
      for (const channel of row.channels) channels.add(channel);
    }

    clusters.push({
      question: primary.question,
      answer: group.answer,
      aliases: [...variants].slice(0, 20).join(', '),
      sampleCount,
      channels: [...channels],
    });
  }

  return clusters;
}

function scanOldChats({ maxCandidates = 300 } = {}) {
  const messages = db.listMessagesForLearning();
  const pairs = extractPairs(messages);
  const clusters = clusterPairs(pairs);

  const existingFaqs = db.listFaqs({ limit: 2000 });
  const existingQuestions = new Set(existingFaqs.map((faq) => db.normalizeFaqQuestion(faq.question)));
  const existingAliases = new Set();
  for (const faq of existingFaqs) {
    for (const part of String(faq.aliases || '').split(/[,;\n|]+/)) {
      const normalized = db.normalizeFaqQuestion(part);
      if (normalized) existingAliases.add(normalized);
    }
  }

  let created = 0;
  let updated = 0;
  let skippedExisting = 0;
  let skippedNoise = 0;

  const ordered = clusters.sort((a, b) => b.sampleCount - a.sampleCount);
  for (const item of ordered) {
    if (created + updated >= maxCandidates) break;
    if (!isUsablePair(item.question, item.answer)) {
      skippedNoise += 1;
      continue;
    }

    const questionNorm = db.normalizeFaqQuestion(item.question);
    if (existingQuestions.has(questionNorm) || existingAliases.has(questionNorm)) {
      skippedExisting += 1;
      continue;
    }

    const result = db.upsertFaqCandidate({
      question: item.question,
      answer: item.answer,
      aliases: item.aliases,
      channel: item.channels[0] || null,
      hasPii: hasPii(item.question) || hasPii(item.answer),
      sampleCount: item.sampleCount,
    });
    if (!result) {
      skippedNoise += 1;
      continue;
    }
    if (result.created) created += 1;
    else updated += 1;
  }

  return {
    scannedMessages: messages.length,
    scannedPairs: pairs.length,
    clusters: clusters.length,
    created,
    updated,
    skippedExisting,
    skippedNoise,
    stats: db.faqCandidateStats(),
  };
}

module.exports = {
  scanOldChats,
  extractPairs,
  clusterPairs,
  isNoise,
  hasPii,
};
