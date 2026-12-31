import React from 'react';
import FundraisingDonorPicker from './FundraisingDonorPicker.jsx';

// Plain functions (not components) that return labelled form fields. Calling them inline keeps the control in the
// parent's element tree, which is what lets the tests drive handlers without a DOM.
// A control is described by its error first and its hint second, so a screen reader reads the problem before the help.

export const fieldId=(prefix,name)=>`${prefix}-${name}`;

export function field({prefix,name,label,error,help,required,className,control}){
  const id=fieldId(prefix,name),errorId=error?`${id}-error`:null,helpId=help?`${id}-help`:null;
  const props={
    id,name,'aria-invalid':error?'true':undefined,'aria-describedby':[errorId,helpId].filter(Boolean).join(' ')||undefined,'aria-required':required?'true':undefined
  };
  return <div className={className?`fr-field ${className}`:'fr-field'} key={name}>
    <label htmlFor={id}>{label}{required?<span className="fr-required"> (required)</span>:null}</label>
    {control(props)}
    {help?<small id={helpId} className="fr-help">{help}</small>:null}
    {error?<small id={errorId} className="fr-error">{error}</small>:null}
  </div>;
}

export const textField=({value,onChange,type='text',inputMode,maxLength,min,max,disabled,readOnly,autoComplete,autoCapitalize,...rest})=>field({
  ...rest,control:props=><input {...props} type={type} value={value} onChange={onChange} inputMode={inputMode} maxLength={maxLength} min={min} max={max} disabled={disabled}
    readOnly={readOnly} autoComplete={autoComplete} autoCapitalize={autoCapitalize}/>
});

export const areaField=({value,onChange,rows=3,maxLength,disabled,...rest})=>field({
  ...rest,control:props=><textarea {...props} rows={rows} value={value} onChange={onChange} maxLength={maxLength} disabled={disabled}/>
});

export const selectField=({value,onChange,options,placeholder,disabled,...rest})=>field({
  ...rest,control:props=><select {...props} value={value} onChange={onChange} disabled={disabled}>
    {placeholder!==undefined?<option value="">{placeholder}</option>:null}
    {options.map(option=><option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </select>
});

// A checkbox keeps its text inside the label so the whole line is the click target.
export function checkField({prefix,name,label,checked,onChange,error,help,disabled}){
  const id=fieldId(prefix,name),errorId=error?`${id}-error`:null,helpId=help?`${id}-help`:null;
  return <div className="fr-field fr-check" key={name}>
    <label htmlFor={id}><input id={id} name={name} type="checkbox" checked={checked} onChange={onChange} disabled={disabled}
       aria-invalid={error?'true':undefined}
       aria-describedby={[errorId,helpId].filter(Boolean).join(' ')||undefined}/> {label}</label>
    {help?<small id={helpId} className="fr-help">{help}</small>:null}
    {error?<small id={errorId} className="fr-error">{error}</small>:null}
  </div>;
}

// Renders one declarative field spec (see fundraisingForms.js). `onValue(name,value)` receives native control changes and donor picks.
export function specField(spec,{prefix,value,error,onValue,client}){
  const base={prefix,name:spec.name,label:spec.label,error,help:spec.help,required:spec.required};
  const onChange=event=>onValue(event.target.name,event.target.type==='checkbox'?event.target.checked:event.target.value);
  if(spec.type==='donor')return <FundraisingDonorPicker key={spec.name} client={client} value={value} onChange={next=>onValue(spec.name,next)} error={error}
    errorId={`${prefix}-${spec.name}-error`} inputId={`${prefix}-${spec.name}`}/>;
  if(spec.type==='checkbox')return checkField({prefix,name:spec.name,label:spec.label,checked:Boolean(value),onChange,error,help:spec.help,disabled:spec.disabled});
  if(spec.type==='textarea')return areaField({...base,value,onChange,rows:spec.rows,maxLength:spec.maxLength});
  if(spec.type==='select')return selectField({...base,value,onChange,options:spec.options,placeholder:spec.placeholder,disabled:spec.disabled});
  return textField({...base,value,onChange,type:spec.type==='date'?'date':'text',inputMode:spec.inputMode??(spec.type==='money'?'decimal':spec.type==='number'?'numeric':undefined),
    min:spec.type==='date'?spec.min:undefined,max:spec.type==='date'?spec.max:undefined,maxLength:spec.maxLength,disabled:spec.disabled,readOnly:spec.readOnly});
}
