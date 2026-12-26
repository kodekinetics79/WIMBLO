import test from 'node:test';
import assert from 'node:assert/strict';
import {loadFocus} from '../src/production/loadFocus.js';

const control=(extra={})=>({isConnected:true,closest:selector=>selector.startsWith(':is(button')?{}:null,...extra});
const landing=()=>({isConnected:true,closest:()=>null});
function page(active,run){
 const previous=globalThis.document;globalThis.document={activeElement:active};
 try{run(globalThis.document,loadFocus());}
 finally{if(previous===undefined)delete globalThis.document;else globalThis.document=previous;}
}

test('a result takes focus when the person has not moved',()=>page(control(),(_,hold)=>{
 hold.start();assert.equal(hold.settle(),true);assert.equal(hold.claim(),true);
}));
test('a result leaves focus on the control the person moved to, for that load only',()=>page(control(),(doc,hold)=>{
 hold.start();doc.activeElement=control();
 assert.equal(hold.settle(),false);assert.equal(hold.claim(),false);
 assert.equal(hold.claim(),true,'a later message still takes focus');
}));
test('the verdict is taken once, when the load settles',()=>page(control(),(doc,hold)=>{
 hold.start();doc.activeElement=control();
 assert.equal(hold.claim(),true,'nothing is held while the load is still running');
 assert.equal(hold.settle(),false);
 assert.equal(hold.settle(),false,'a failure found after the response keeps the verdict');
}));
test('a result takes focus when the control the person used has gone',()=>page(control(),(doc,hold)=>{
 hold.start();doc.activeElement=landing();
 assert.equal(hold.settle(),true);
}));
test('a first load with nothing focused hands focus to the result unless the person reaches a control',()=>{
 page(landing(),(_,hold)=>{hold.start();assert.equal(hold.settle(),true);});
 page(landing(),(doc,hold)=>{hold.start();doc.activeElement=control();assert.equal(hold.settle(),false);});
});
test('of two overlapping loads the later one decides',()=>page(control(),(doc,hold)=>{
 hold.start();
 doc.activeElement=control();hold.start();
 assert.equal(hold.settle(),true,'the person has stayed on the control that started the second load');
 hold.start();doc.activeElement=control();hold.start();doc.activeElement=control();
 assert.equal(hold.settle(),false);
}));
test('a load after a save, or one with nothing to compare, takes focus',()=>page(control(),(doc,hold)=>{
 hold.start(false);doc.activeElement=control();assert.equal(hold.settle(),true);
 assert.equal(loadFocus().settle(),true);
}));
test('focus handed back by a closing dialog is not the person moving',()=>{
 const box={isConnected:true};
 const inside=control({closest:selector=>selector==='dialog'?box:{}});
 page(inside,(doc,hold)=>{hold.start();box.isConnected=false;doc.activeElement=control();assert.equal(hold.settle(),true);});
 box.isConnected=true;
 page(inside,(doc,hold)=>{hold.start();doc.activeElement=control();assert.equal(hold.settle(),false,'moving inside an open dialog is moving');});
});
test('after a background recheck the person keeps a control that survives, and a removed one is replaced',()=>page(control(),(doc,hold)=>{
 hold.keep();assert.equal(hold.settle(),true);assert.equal(hold.claim(),false);
 assert.equal(hold.claim(),true,'the next message still takes focus');
 hold.keep();doc.activeElement=landing();assert.equal(hold.claim(),true);
 doc.activeElement=control();hold.keep();hold.start();assert.equal(hold.claim(),true,'a load the person asked for replaces it');
}));
test('a control reached after the response but before the result is drawn keeps focus',()=>{
 page(landing(),(doc,hold)=>{
  hold.start();assert.equal(hold.settle(),true);
  doc.activeElement=control();
  assert.equal(hold.claim(),false);assert.equal(hold.claim(),true,'for that load only');
 });
 page(control(),(doc,hold)=>{
  hold.start();hold.settle();doc.activeElement=landing();
  assert.equal(hold.claim(),true,'a control the result removed does not count');
 });
 page(control(),(doc,hold)=>{
  hold.start(false);hold.settle();doc.activeElement=control();
  assert.equal(hold.claim(),true,'after a save the closing dialog moves focus itself');
 });
 const box={isConnected:true};
 page(control({closest:selector=>selector==='dialog'?box:{}}),(doc,hold)=>{
  hold.start();hold.settle();box.isConnected=false;doc.activeElement=control();
  assert.equal(hold.claim(),true,'a dialog that closes with the result hands focus back by itself');
 });
});
test('once the result is drawn, moving on does not silence a later message',()=>{
 page(landing(),(doc,hold)=>{
  hold.render();hold.start();hold.render();hold.settle();hold.render();
  doc.activeElement=control();hold.render();
  assert.equal(hold.claim(),true);
 });
 page(landing(),(doc,hold)=>{
  hold.render();hold.start();hold.render();hold.settle();hold.render();doc.activeElement=control();
  assert.equal(hold.claim(),false,'a control reached before the result was drawn still counts');
 });
});
test('a dialog opened during the load may close with the result and hand focus back',()=>page(control(),(doc,hold)=>{
 const box={isConnected:true};
 hold.start();doc.activeElement={isConnected:true,closest:selector=>selector==='dialog'?box:null};
 assert.equal(hold.settle(),true);
 box.isConnected=false;doc.activeElement=control();
 assert.equal(hold.claim(),true);
}));
test('a dialog whose button was disabled for the load may still close and hand focus back',()=>{
 const box={isConnected:true},trigger={isConnected:true,closest:selector=>selector==='dialog'?box:{}};
 page(trigger,(doc,hold)=>{
  hold.start();doc.activeElement=landing();
  assert.equal(hold.settle(),true);
  box.isConnected=false;doc.activeElement=control();
  assert.equal(hold.claim(),true);
 });
});
