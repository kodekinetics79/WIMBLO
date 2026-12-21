import assert from 'node:assert/strict';
import {responseFor,noOverflow} from './core-journey.mjs';
import {button,navigate,checkPanel,runWorkspace} from './core-workspace-browser.mjs';

async function catalog(page,viewer,account,mobile){
 const path='/api/crm/products';
 const field=name=>page.locator('[name="'+name+'"]');
 async function open(p){
  const pending=responseFor(p,path,'GET');
  await button(p,'Products and services').click();
  const response=await pending;
  assert.equal(response.status(),200);
  return (await response.json()).products;
 }
 await navigate(page,mobile,'Sales');
 assert.deepEqual(await open(page),[]);
 await button(page,'Add product or service').click();
 await field('productSku').fill('TRAIN-01');
 await field('productName').fill('Volunteer training');
 await field('productKind').selectOption('service');
 await field('productPrice').fill('49.95');
 await field('productCurrency').fill('CAD');
 await checkPanel(page,field('productSku').locator('xpath=ancestor::form'),{alignStart:true});
 const create=responseFor(page,path,'POST');
 await button(page,'Create item').click();
 const response=await create;
 assert.equal(response.status(),201);
 const {product}=await response.json();
 assert.equal(product.kind,'service');
 assert.equal(product.unitPriceCents,4995);
 assert.equal(product.currency,'CAD');
 const row=p=>p.locator('li[data-product-id="'+product.productId+'"]');
 await row(page).waitFor();
 await field('productSearch').fill('TRAIN-01');
 const search=responseFor(page,path,'GET');
 await button(page,'Search catalog').click();
 const matching=await search;
 assert.equal(new URL(matching.url()).searchParams.get('q'),'TRAIN-01');
 assert.equal((await matching.json()).products.length,1);
 await button(row(page),'Edit').click();
 await field('productPrice').fill('55.75');
 async function change(label,version,status){
  const pending=responseFor(page,path+'/'+product.productId,'PATCH');
  await button(page,label).click();
  const res=await pending;
  assert.equal(res.status(),200);
  const {product:saved}=await res.json();
  assert.equal(saved.version,version);
  assert.equal(saved.status,status);
  assert.equal(saved.unitPriceCents,5575);
  assert.equal(saved.sku,product.sku);
 }
 await change('Save changes',2,'active');
 await button(row(page),'Archive').click();
 await change('Confirm archive',3,'archived');
 await row(page).waitFor({state:'detached'});
 await field('productStatus').selectOption('archived');
 await button(row(page),'Restore').click();
 await change('Confirm restore',4,'active');
 await page.reload();
 const [restored]=await open(page);
 assert.equal(restored.productId,product.productId);
 assert.equal(restored.version,4);
 assert.equal(restored.unitPriceCents,5575);
 await noOverflow(page);
 await navigate(viewer,mobile,'Sales Read-only');
 assert.deepEqual(await open(viewer),[restored]);
 await row(viewer).waitFor();
 assert.equal(await button(viewer,'Add product or service').count(),0);
 for(const label of ['Edit','Archive','Restore'])assert.equal(await button(row(viewer),label).count(),0);
 await noOverflow(viewer);
 return {created:true,edited:true,searched:true,restored:true,viewerReadOnly:true,noOverflow:true};
}

export function runSalesCatalog(options){
 return runWorkspace(options,catalog,{includeSales:true});
}
