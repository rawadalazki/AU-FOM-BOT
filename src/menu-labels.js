const icons = new Map([
  ['faculty of medicine files', '📚'],
  ['faculty of human medicine files', '📚'],
  ['university information', '🏛️'],
  ['faculty information', '📝'],
  ['college information', '📝'],
  ['links and contact', '🔗'],
  ['links and communication', '🔗'],
  ['links & contact', '🔗'],
  ['admin panel', '⚙️'],
  ['ملفات كلية الطب البشري', '📚'],
  ['معلومات جامعية', '🏛️'],
  ['معلومات الكلية', '📝'],
  ['روابط وتواصل', '🔗'],
  ['لوحة تحكم المشرفين', '⚙️']
]);

function button(title, lang, hidden = false) {
  const emojis = [];
  const label = (title || '').replace(/\p{Bidi_Control}/gu, '')
    .replace(/\p{RGI_Emoji}|\p{Extended_Pictographic}\uFE0F?/gv, icon => {
      emojis.push(icon);
      return ' ';
    }).replace(/\s+/gu, ' ').trim();
  const key = label.normalize('NFC').replace(/[\u0640\u064B-\u065F]/gu, '');
  const icon = hidden ? '🙈' : icons.get(key.toLowerCase()) || emojis[0] || '📁';
  return (lang === 'ar' ? '\u200F' : '\u200E') + icon + (label ? ' ' + label : '');
}

// A Telegram reply keyboard returns the displayed text, not an item ID.
function labels(items, lang) {
  const result = new Map();
  const seen = new Set();
  for (const item of [...items].sort((a, b) => a.id - b.id)) {
    const title = lang === 'ar' ? item.title_ar : item.title_en;
    const base = button(title, lang, item.is_hidden === true);
    let value = base;
    let n = 1;
    while (seen.has(value)) value = base + ' (' + (++n) + ')';
    seen.add(value);
    result.set(item.id, value);
  }
  return result;
}

module.exports = { button, labels };
