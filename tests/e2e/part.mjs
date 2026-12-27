import nodeTest from 'node:test';

// "1/2" runs the first, third, fifth… test and "2/2" the others, so the parts together always run every test once.
export function inPart(value='1/1'){
 const [part,parts]=/^[1-9]\/[1-9]$/.test(value)?value.split('/').map(Number):[];
 if(!part||part>parts)throw new Error('E2E_PART must look like 1/2.');
 let index=0;
 return()=>index++%parts===part-1;
}
const mine=inPart(process.env.E2E_PART||undefined);
export default (name,run)=>mine()?nodeTest(name,run):undefined;
