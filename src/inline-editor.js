const db = require('../database');
const cache = require('../cache');
const {createHash}=require('node:crypto');
const digest=raw=>createHash('sha256').update(raw||'').digest('hex').slice(0,12);
const tr=(lang,a,b)=>lang==='ar'?a:b;
const stale=lang=>tr(lang,'تغيّرت الأزرار. افتح تفاصيل القائمة مجدداً.','Buttons changed. Reopen menu details.');
function parse(raw) {
  const list=JSON.parse(raw||'[]');
  if (!Array.isArray(list)) throw Error('Invalid button list');
  return list;
}
function valid(value) {
  if (!value || /[\r\n]/.test(value)) return false;
  if (value.startsWith('@')) return /^@[\w]+$/.test(value);
  if (/^(https?:\/\/|tg:\/\/)/.test(value)) {
    try { return !/\s/.test(value) && !!new URL(value).hostname; } catch {return false;}
  }
  if (/^[\w-]+(\.[\w-]+)+\.[a-z]+(\/\S*)?$/i.test(value) || /^[\w-]+\.[a-z]+(\/\S*)?$/i.test(value)) return true;
  return !value.includes('://') && !value.startsWith('http') && Buffer.byteLength('btn_cmd_'+value)<=64;
}
async function write(faculty,menu,list) {
  const res=await db.runQuery(`UPDATE menus SET inline_buttons=$1 WHERE id=$2 AND faculty_id=$3
    AND inline_buttons IS NOT DISTINCT FROM $4 RETURNING id`,
    [list.length?JSON.stringify(list):null,menu.id,faculty,menu.inline_buttons??null]);
  if (!res.rows.length) return false;
  await Promise.all([cache.del('menu:id:'+menu.id),cache.del('menus:faculty:'+faculty)]);
  return true;
}
async function get(bot,chat,id) {
  if (!await db.hasPermission(chat,bot.facultyId,'MANAGE_FOLDERS') &&
      !await db.hasPermission(chat,bot.facultyId,'MANAGE_FILES')) return;
  const {rows}=await db.runQuery('SELECT * FROM menus WHERE id=$1 AND faculty_id=$2',[id,bot.facultyId]);
  return rows[0];
}
async function finish(bot,chat,lang,m) {
  await db.setAdminState(bot.facultyId,chat,{action:'managing_menus',currentMenuId:m.parent_id,viewingMenuDetailsId:m.id});
  return bot.sendAdminMenuDetails(chat,m.id,lang);
}
async function select(bot,chat,lang,data) {
  const [,id,op='list',idx='0',rev]=data.split(':');
  const msg=(text,kb)=>bot.apiCall('sendMessage',{chat_id:chat,text,...(kb?{reply_markup:{inline_keyboard:kb}}:{})});
  if (!/^\d+$/.test(id)) return;
  const m=await get(bot,chat,id);
  if (!m) return msg(tr(lang,'لا تملك صلاحية التعديل.','No permission.'));
  const hash=digest(m.inline_buttons), i=Number(idx);
  if (!['list','clear'].includes(op) && rev!==hash) return msg(stale(lang));
  let buttons;
  try { buttons=parse(m.inline_buttons); }
  catch { return msg(tr(lang,'تعذّرت قراءة الأزرار. لم تُغيّر البيانات.','Cannot read the buttons. No changes were made.')); }
  const btn=(text,action,index=i)=>({text,callback_data:['ib',id,action,index,hash].join(':')});
  if (op==='clear') return msg(tr(lang,'حذف جميع الأزرار الشفافة لهذه القائمة؟','Delete all inline buttons from this menu?'),[
    [btn(tr(lang,'تأكيد حذف الكل','Confirm delete all'),'clearok'),btn(tr(lang,'إلغاء','Cancel'),'list')]]);
  if (op==='clearok') {
    if (!await write(bot.facultyId,m,[])) return msg(stale(lang));
    return finish(bot,chat,lang,m);
  }
  if (op==='list' || op==='page') {
    if (!buttons.length) return msg(tr(lang,'لا توجد أزرار شفافة.','No inline buttons.'));
    const rows=buttons.slice(i,i+10).map((b,j)=>[btn((i+j+1)+'. '+String(lang==='ar'?b.text_ar:b.text_en||b.text_ar).slice(0,60),'pick',i+j)]);
    if (i>0) rows.push([btn('◀','page',i-10)]);
    if (i+10<buttons.length) rows.push([btn('▶','page',i+10)]);
    return msg(tr(lang,'اختر الزر المراد تعديله','Select a button'),rows);
  }
  const b=buttons[i];
  if (!b) return msg(stale(lang));
  if (op==='pick') return msg([b.text_ar,b.text_en,b.url].join('\n').slice(0,4000),[
    [btn(tr(lang,'النص العربي','Arabic text'),'ar'),btn(tr(lang,'النص الإنجليزي','English text'),'en')],
    [btn(tr(lang,'الرابط أو الأمر','Link or command'),'url')],
    [btn(tr(lang,'حذف هذا الزر','Delete this button'),'remove')]]);
  if (op==='remove') return msg(tr(lang,'حذف الزر المحدد فقط؟','Delete only this button?'),[
    [btn(tr(lang,'تأكيد الحذف','Confirm delete'),'confirm'),btn(tr(lang,'إلغاء','Cancel'),'pick')]]);
  if (op==='confirm') {
    buttons.splice(i,1);
    if (!await write(bot.facultyId,m,buttons)) return msg(stale(lang));
    return finish(bot,chat,lang,m);
  }
  if (!['ar','en','url'].includes(op)) return;
  await db.setAdminState(bot.facultyId,chat,{action:'inline_field',menuId:m.id,index:i,field:op==='url'?op:'text_'+op,rev});
  return msg(tr(lang,'أرسل القيمة الجديدة فقط، أو /cancel للإلغاء.','Send the new value or /cancel.'));
}
async function save(bot,chat,lang,state,text) {
  const msg=text=>bot.apiCall('sendMessage',{chat_id:chat,text});
  const m=await get(bot,chat,state.menuId);
  if (!m) return msg(tr(lang,'لا تملك صلاحية التعديل.','No permission.'));
  let list;
  try { list=parse(m.inline_buttons); }
  catch { return msg(tr(lang,'تعذّرت قراءة الأزرار. لم تُغيّر البيانات.','Cannot read the buttons. No changes were made.')); }
  const invalid=()=>msg(tr(lang,'تحقق من النص والرابط أو الأمر ثم أعد المحاولة.','Check the text and target, then retry.'));
  if (state.action==='inline_field') {
    if (text==='/cancel') return finish(bot,chat,lang,m);
    if (state.rev!==digest(m.inline_buttons)||!list[state.index]) {
      await msg(stale(lang));return finish(bot,chat,lang,m);
    }
    const value=text.trim();
    if (!value || /[\r\n]/.test(value) || (state.field==='url'?!valid(value):value.length>100)) return invalid();
    list[state.index][state.field]=value;
  } else if (text==='/clear') return select(bot,chat,lang,'ib:'+m.id+':clear');
  else {
    const lines=text.trim().split(/\r?\n/).filter(x=>x.trim());
    if (!lines.length || lines.length>25) return invalid();
    for(const line of lines) {
      const match=line.match(/^(.+?)\s+-\s+(.+)$/)||line.match(/^([^-]+)-(.+)$/);
      const title=(match?match[1]:line).trim(),url=(match?match[2]:line).trim();
      if (!title || title.length>100 || !valid(url)) return invalid();
      list.push({text_ar:title,text_en:await bot.translateArToEn(title),url});
    }
  }
  if (!await write(bot.facultyId,m,list)) return msg(stale(lang));
  return finish(bot,chat,lang,m);
}
module.exports={select,save,write};
