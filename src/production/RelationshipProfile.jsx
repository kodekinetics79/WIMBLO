import {signInAgain} from '../../shared/signInAgain.js';
import React,{useEffect,useRef,useState} from 'react';
import {useLoadFocus} from './loadFocus.js';
import './RelationshipProfile.css';
import {useWording} from './wording.jsx';
import {lower} from '../../shared/organizationWording.js';

const types={text:'Text',number:'Number',date:'Date',boolean:'Yes or no'};
const safeText=text=>typeof text==='string'&&!/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(text);
const clean=(text,max)=>safeText(text)&&text.trim()&&text===text.trim()&&text.length<=max;
const unique=names=>new Set(names.map(name=>name.toLowerCase().normalize('NFC'))).size===names.length;
const namesValid=names=>Array.isArray(names)&&names.length<=50&&names.every(name=>clean(name,80)&&!name.includes(','))&&unique(names);
const fieldValid=field=>field&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(field.fieldId)&&clean(field.label,80)
  &&Object.hasOwn(types,field.fieldType)&&Number.isSafeInteger(field.version)&&field.version>0;
const fieldsValid=fields=>Array.isArray(fields)&&fields.length<=50&&fields.every(fieldValid)
  &&unique(fields.map(field=>field.label))&&unique(fields.map(field=>field.fieldId));
function valueValid(type,value){
  if(type==='text')return clean(value,500);
  if(type==='number')return Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER;
  if(type==='boolean')return typeof value==='boolean';
  return type==='date'&&typeof value==='string'&&/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)
    &&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().startsWith(value);
}
function profileValid(profile,partyId,fields){
  const values=profile?.fieldValues;
  return profile?.partyId===partyId&&Number.isSafeInteger(profile.version)&&profile.version>=0
    &&namesValid(profile.tags)&&namesValid(profile.lists)&&values&&typeof values==='object'&&!Array.isArray(values)
    &&Object.entries(values).every(([id,value])=>valueValid(fields.find(field=>field.fieldId===id)?.fieldType,value));
}
function toDraft(profile){
  return {tags:profile.tags.join(', '),lists:profile.lists.join(', '),
    ...Object.fromEntries(Object.entries(profile.fieldValues).map(([key,value])=>[key,String(value)]))};
}
function buildProfile({draft,profile,fields}){
  const body={expectedVersion:profile.version,fieldValues:{}};
  for(const name of ['tags','lists']){
    const values=draft[name].trim()?draft[name].split(',').map(value=>value.trim()):[];
    if(!safeText(draft[name])||!namesValid(values))return {name,error:'Enter up to 50 distinct '+name+', each 1 to 80 characters. Separate them with commas.'};
    body[name]=values;
  }
  for(const {fieldId:name,fieldType,label} of fields){
    if(!safeText(draft[name]??''))return {name,error:'Remove control characters from '+label+'.'};
    const raw=(draft[name]??'').trim();
    if(!raw)continue;
    let value=raw;
    if(fieldType==='number')value=/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)?Number(raw):NaN;
    if(fieldType==='boolean')value=raw==='true'?true:raw==='false'?false:null;
    if(!valueValid(fieldType,value))return {name,error:'Check '+label+'. '+({
      date:'Enter a real calendar date.',text:'Use up to 500 characters without control characters.',
      number:'Enter a finite number between −9007199254740991 and 9007199254740991.',boolean:'Choose Yes, No or Not set.'
    })[fieldType]};
    body.fieldValues[name]=value;
  }
  return {body};
}
function matches(profile,body){
  return JSON.stringify(profile.tags)===JSON.stringify(body.tags)&&JSON.stringify(profile.lists)===JSON.stringify(body.lists)
    &&Object.keys(profile.fieldValues).length===Object.keys(body.fieldValues).length
    &&Object.entries(body.fieldValues).every(([id,value])=>profile.fieldValues[id]===value);
}
const initial={fields:[],profile:null,draft:{},fieldLabel:'',fieldType:'text',busy:'',locked:false,error:'',invalid:'',notice:''};

export default function RelationshipProfile({client,party,writable=false,administrator=false,disabled=false}){
  const {partyId,status}=party;
  const {terms}=useWording();
  const path='/crm/parties/'+encodeURIComponent(partyId)+'/profile';
  const editable=writable&&status==='active';
  const [state,setState]=useState(initial);
  const scope=useRef(null),section=useRef(null),feedback=useRef(null),live=useRef(null);
  live.current={client,partyId,status,writable,administrator,disabled};
  function current(token){
    const now=live.current;
    return token&&scope.current===token&&token.client===now.client&&token.partyId===now.partyId&&token.status===now.status
      &&token.writable===now.writable&&token.administrator===now.administrator;
  }
  function update(token,patch){
    if(!current(token))return;
    token.state={...token.state,...patch};setState(token.state);
  }
  const hold=useLoadFocus();
  async function load(token,reload=false){
    if(!current(token)||token.state.busy)return;
    hold.start();
    update(token,{...initial,busy:'Loading profile…'});
    try{
      const options={signal:token.controller.signal};
      const [{fields},{profile}]=await Promise.all([client.request('/crm/fields',options),client.request(path,options)]);
      if(!fieldsValid(fields)||!profileValid(profile,partyId,fields))throw new Error();
      if(reload&&current(token))hold.settle();
      update(token,{fields,profile,draft:toDraft(profile),busy:'',notice:reload?'Profile reloaded.':''});
    }catch{if(current(token))hold.settle();update(token,{busy:'',error:'The relationship profile is unavailable. Reload to try again.'});}
  }
  useEffect(()=>{
    const token={client,partyId,status,writable,administrator,state:initial,controller:new AbortController()};
    scope.current=token;load(token);
    return()=>{scope.current=null;token.controller.abort();};
  },[client,partyId,status,writable,administrator]);
  useEffect(()=>{
    if(!hold.claim())return;
    if(state.invalid)section.current?.querySelector('[aria-invalid="true"]')?.focus();
    else if(state.error||state.notice)feedback.current?.focus();
  },[state.error,state.notice,state.invalid]);

  const token=scope.current;
  const visible=current(token)&&token.state===state?state:initial;
  const {fields,profile,draft,fieldLabel,fieldType,busy,locked,error,invalid,notice}=visible;
  const changes=profile&&editable?buildProfile(visible):null;
  const unchanged=changes?.body?matches(profile,changes.body):false;
  const canEdit=()=>current(token)&&token.state===state&&editable&&profile&&!busy&&!locked&&!live.current.disabled;
  function change({target:{name,value}}){
    if(!canEdit())return;
    const definition=name==='fieldLabel'||name==='fieldType';
    if(definition&&!administrator)return;
    update(token,{error:'',notice:'',invalid:'',...(definition?{[name]:value}:{draft:{...draft,[name]:value}})});
  }
  function fieldProps(name){
    return {name,value:draft[name]??'',onChange:change,'aria-invalid':invalid===name||undefined,'aria-describedby':invalid===name?'profile-error':undefined};
  }
  async function submit(event,creating){
    event.preventDefault();
    if(!canEdit()||creating&&!administrator)return;
    const invalidControl=event.currentTarget?.querySelector(':invalid');
    if(invalidControl){update(token,{invalid:invalidControl.name,error:'Check the entered value.',notice:''});return;}
    const label=fieldLabel.trim();
    let body;
    if(creating){
      if(fields.length>=50||!safeText(fieldLabel)||!clean(label,80)||!Object.hasOwn(types,fieldType)||!unique([...fields.map(field=>field.label),label])){
        update(token,{invalid:'fieldLabel',error:'Enter a unique field label of 1 to 80 characters.',notice:''});return;
      }
      body={label,fieldType};
    }else{
      if(unchanged)return;
      if(changes.error){update(token,{invalid:changes.name,error:changes.error,notice:''});return;}
      body=changes.body;
    }
    update(token,{busy:creating?'Creating field…':'Saving profile…',notice:'',error:'',invalid:''});
    try{
      const result=await client.request(creating?'/crm/fields':path,{method:creating?'POST':'PUT',body,signal:token.controller.signal});
      if(!current(token))return;
      if(creating){
        const next=[...fields,result?.field];
        if(!fieldsValid(next)||result.field.label!==label||result.field.fieldType!==fieldType)throw new Error();
        update(token,{fields:next,fieldLabel:'',fieldType:'text',busy:'',notice:'Custom field created.'});
      }else{
        const saved=result?.profile;
        if(!profileValid(saved,partyId,fields)||saved.version!==profile.version+1||!matches(saved,body))throw new Error();
        update(token,{profile:saved,draft:toDraft(saved),busy:'',notice:'Profile saved.'});
      }
    }catch(e){
      const rejected=e?.status===400;
      const error=e?.status===409?(creating?'The workspace field list changed. Check available labels and the 50-field limit.':'This profile changed elsewhere.')
        :signInAgain(e)?signInAgain(e):[401,403].includes(e?.status)?'Check your access and sign in again before editing.'
          :rejected?'Check your entries and try again.':'We could not confirm the change.';
      update(token,{busy:'',locked:!rejected,error:error+(rejected?'':' Your draft is shown below. Reloading discards unsaved changes.')});
    }
  }
  const blocked=!!busy||locked||disabled;
  return <section className="relationship-profile" aria-label="Relationship profile" ref={section}>
    <h3>Relationship profile</h3>
    {busy?<p role="status">{busy}</p>:null}
    {error?<p role="alert" id="profile-error" className="prod-inline-error" tabIndex={-1} ref={feedback}>{error}</p>:null}
    {notice?<p role="status" tabIndex={-1} ref={feedback}>{notice}</p>:null}
    {error&&(!profile||locked)?<button type="button" disabled={!!busy} onClick={()=>load(token,true)}>Reload profile</button>:null}
    {profile&&!editable?<><p>This profile is read-only.</p><dl>
      <dt>Tags</dt><dd>{profile.tags.join(', ')||'None'}</dd>
      <dt>Lists</dt><dd>{profile.lists.join(', ')||'None'}</dd>
      {fields.map(({fieldId,label})=>{
        const value=profile.fieldValues[fieldId];
        return <React.Fragment key={fieldId}><dt>{label}</dt><dd>{typeof value==='boolean'?(value?'Yes':'No'):value??'Not set'}</dd></React.Fragment>;
      })}
    </dl></>:null}
    {profile&&editable?<form aria-label="Profile details" onSubmit={event=>submit(event,false)} noValidate>
      <fieldset disabled={blocked}>
        <legend className="sr-only">Profile details</legend>
        <p id="profile-names">Separate names with commas. Use up to 50 tags and 50 lists, with 80 characters per name.</p>
        <div className="profile-grid">
          {['tags','lists'].map(name=><label key={name}>{name==='tags'?'Tags':'Lists'}
            <input type="text" {...fieldProps(name)} aria-describedby={invalid===name?'profile-names profile-error':'profile-names'}/></label>)}
        </div>
        {fields.length?<><h4>Custom fields</h4>
          <div className="profile-grid">{fields.map(({fieldId,label,fieldType:type})=>
            <label key={fieldId} htmlFor={'profile-'+fieldId}>{label}
              {type==='boolean'?<select id={'profile-'+fieldId} {...fieldProps(fieldId)}>
                <option value="">Not set</option><option value="true">Yes</option><option value="false">No</option>
              </select>:<input id={'profile-'+fieldId} {...fieldProps(fieldId)} type={type} step={type==='number'?'any':undefined} maxLength={type==='text'?500:undefined}/>}
            </label>)}</div>
        </>:null}
        <button type="submit" disabled={blocked||unchanged}>Save profile</button>
      </fieldset>
    </form>:null}
    {profile&&editable&&administrator?<form aria-label="Create custom field" onSubmit={event=>submit(event,true)} noValidate>
      <fieldset disabled={blocked||fields.length>=50}>
        <legend>Create custom field</legend>
        <p>{fields.length>=50?'This workspace has reached the limit of 50 custom fields.':`New fields are available on all ${lower(terms.person.plural)} and ${lower(terms.organization.plural)} in this workspace.`}</p>
        <div className="profile-grid">
          <label>Field label<input name="fieldLabel" maxLength={80} value={fieldLabel} onChange={change} aria-invalid={invalid==='fieldLabel'||undefined}
            aria-describedby={invalid==='fieldLabel'?'profile-error':undefined}/></label>
          <label>Field type<select name="fieldType" value={fieldType} onChange={change}>
            {Object.entries(types).map(([value,label])=><option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        <button type="submit">Create field</button>
      </fieldset>
    </form>:null}
  </section>;
}
