const db = require('../../database');
const prefs = require('../notification-settings');
const delivery = require('../delivery');

async function notify(id, from, type, content='') {
  const faculty = await db.getFacultyById(id);
  if (!faculty?.monitoring_enabled || !from || from.is_bot) return;
  const mode = await prefs.mode(id);
  if (mode!=='all' && mode!==type && !(mode==='events' && type!=='message')) return;
  const admins=await db.getAdminsByFaculty(id);
  const owner=admins.find(a=>a.role==='OWNER');
  if (!owner || admins.some(a=>String(a.chat_id)===String(from.id))) return;
  const title={new:'🟢 مستخدم جديد',blocked:'🚫 حظر المستخدم البوت',message:'💬 تفاعل'}[type];
  const name=[from.first_name,from.last_name].filter(Boolean).join(' ')
    .replace(/\p{Bidi_Control}/gu,'').replace(/\s+/gu,' ').trim();
  const account=from.username ? '@'+from.username : 'لا يوجد اسم مستخدم';
  const prefix=title+'\n👤 الاسم: ';
  const display=name || (from.username ? account : 'فتح الحساب');
  const text=[prefix+display,'🔗 الحساب: '+account,
    '🆔 المعرّف: '+from.id,content && '💬 المحتوى: '+content].filter(Boolean).join('\n');
  // Telegram measures entity offsets and lengths in UTF-16 code units, like JS strings.
  const entities=/^[1-9]\d*$/.test(String(from.id)) ? [{
    type:'text_link',offset:prefix.length,length:display.length,url:'tg://user?id='+from.id
  }] : [];
  await delivery.enqueue(id,'live','sendMessage',{chat_id:owner.chat_id,
    text:Array.from(text).slice(0,2000).join(''),entities,disable_notification:true});
}
async function block(id,chat,profile) {
  const {rows}=await db.runQuery(`UPDATE bot_users SET is_blocked=true
    WHERE faculty_id=$1 AND platform='telegram' AND chat_id=$2 AND is_blocked IS NOT TRUE
    RETURNING id`,[id,String(chat)]);
  if (rows.length) await notify(id,{...profile,id:chat},'blocked');
}
async function onIncomingUpdate(id,update,stats={}) {
  console.log('[Monitor] Update Received');
  const msg=update.message || update.edited_message;
  const from=msg?.from || update.callback_query?.from;
  if (!from) return;
  const text=msg?.text || msg?.caption || update.callback_query?.data ||
    (msg?.document?'[ملف]':msg?.photo?'[صورة]':msg?.voice?'[صوت]':'[وسائط]');
  return notify(id,from,stats.fresh?'new':'message',stats.fresh?'':text);
}

// Keep the existing URL, token and pending updates. Do not replace external webhooks.
async function syncSubscriptions() {
  const base=process.env.WEBHOOK_URL?.replace(/\/$/,'');
  if (!base || !process.env.WEBHOOK_SECRET) return;
  const manager=require('../../bot-manager');
  for(const f of await db.getFaculties()) {
    if (!f.telegram_token || !f.bot_enabled) continue;
    try {
      const svc=await manager.getBotService(f.id);
      const info=await svc.apiCall('getWebhookInfo',{});
      const url=base+'/api/telegram/webhook/'+f.id;
      if (!info.ok || info.result.url!==url) {
        console.warn('[monitor] webhook unchanged',f.id);
        continue;
      }
      const allowed=info.result.allowed_updates;
      if (allowed?.length && !allowed.includes('my_chat_member')) {
        const res=await svc.apiCall('setWebhook',{url,allowed_updates:[...allowed,'my_chat_member'],
          max_connections:info.result.max_connections,drop_pending_updates:false,
          secret_token:manager.getWebhookSecret(f.id)});
        if (!res.ok) throw Error();
        const check=await svc.apiCall('getWebhookInfo',{});
        if (!check.ok || check.result.url!==url || !check.result.allowed_updates?.includes('my_chat_member')) throw Error();
      }
      console.info('[monitor] block events enabled',f.id);
    } catch {console.warn('[monitor] could not verify block events',f.id);}
  }
}
module.exports={onIncomingUpdate,block,syncSubscriptions};
