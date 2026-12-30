const db = require('../database');
const modes = {
  all:['كل الرسائل','All messages'],
  new:['المستخدمون الجدد فقط','New users only'],
  blocked:['الحظر فقط','Blocks only'],
  events:['الدخول الجديد والحظر','New users and blocks']
};
const key = (id,name) => 'bot:'+id+':'+name;
async function enabled(id) {
  const {rows} = await db.runQuery('SELECT value FROM system_settings WHERE key=$1',[key(id,'summary')]);
  return rows[0]?.value !== false;
}
async function mode(id) {
  const {rows}=await db.runQuery('SELECT value FROM system_settings WHERE key=$1',[key(id,'mode')]);
  const value=rows[0]?.value;
  return Object.hasOwn(modes,value) ? value : 'all';
}
async function recipients(id) {
  const admins = await db.getAdminsByFaculty(id);
  const ids = admins.filter(a=>['OWNER','DEPUTY_ADMIN'].includes(a.role)).map(a=>String(a.chat_id));
  return [...new Set(ids)];
}
async function panel(bot,chat,lang,action='show',messageId) {
  const id=bot.facultyId, ar=lang==='ar', tr=(a,b)=>ar?a:b;
  if (!await db.hasPermission(chat,id,'MONITORING')) return;
  if (['start','stop'].includes(action)) await db.updateMonitoringEnabled(id,action==='start');
  const summary=['yes','no'].includes(action);
  if (summary || Object.hasOwn(modes,action)) {
    if (!await db.setSystemSetting(key(id,summary?'summary':'mode'),summary?action==='yes':action))
      return bot.apiCall('sendMessage',{chat_id:chat,text:tr('تعذّر حفظ الإعداد.','Could not save setting.')});
  }
  if (action==='no') {
    await db.runQuery('UPDATE bot_activity SET reported=true WHERE faculty_id=$1 AND NOT reported',[id]);
    await db.runQuery("DELETE FROM bot_outbox WHERE faculty_id=$1 AND kind='summary'",[id]);
  }
  if (action==='stop' || Object.hasOwn(modes,action))
    await db.runQuery("DELETE FROM bot_outbox WHERE faculty_id=$1 AND kind='live'",[id]);
  const live=(await db.getFacultyById(id)).monitoring_enabled;
  const reports=await enabled(id), selected=await mode(id);
  const status=v=>v?tr('مفعّل','On'):tr('متوقف','Off');
  const btn=(text,k)=>({text,callback_data:'prefs:'+k});
  const keyboard=[
    [btn(live?tr('إيقاف المراقبة','Stop monitoring'):tr('تشغيل المراقبة','Start monitoring'),live?'stop':'start')],
    ...Object.entries(modes).map(([k,v])=>[btn((selected===k?'✓ ':'')+v[ar?0:1],k)]),
    [btn(reports?tr('إيقاف الملخص','Disable summary'):tr('تفعيل الملخص','Enable summary'),reports?'no':'yes')]
  ];
  const text=[tr('المراقبة المباشرة للمالك','Live monitoring for owner')+' • '+status(live),
    tr('النمط','Mode')+' • '+modes[selected][ar?0:1],
    tr('ملخص كل ١٥ دقيقة للمالك والنواب عند النشاط','15-minute activity summary for owner and deputies')+' • '+status(reports),
    tr('اختيار النمط لا يشغّل المراقبة. التنبيهات الحرجة مستقلة.','Selecting a mode does not start monitoring. Critical alerts are independent.')].join('\n');
  return bot.apiCall(messageId?'editMessageText':'sendMessage',{chat_id:chat,text,
    ...(messageId?{message_id:messageId}:{}),reply_markup:{inline_keyboard:keyboard}});
}
module.exports={panel,mode,enabled,recipients};
