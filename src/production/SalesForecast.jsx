import React,{useState} from 'react';
import {openForecast,stageForecast,formatForecastAmount} from '../../shared/salesForecast.js';
import {useWording} from './wording.jsx';
import './SalesForecast.css';
import {lower} from '../../shared/organizationWording.js';

function ForecastRows({rows,stage=false}){
 const {locale,terms}=useWording();
 const currencyTag=currency=>stage?{'data-stage-currency':currency}:{'data-forecast-currency':currency};
 const totalTag=key=>stage?{'data-stage-total':key}:{'data-forecast-total':key};
 return rows.map(({currency,count,gross,weighted})=>
  <dl key={currency} {...currencyTag(currency)}>
   <div><dt>Open {lower(terms.opportunity.plural)}</dt><dd {...totalTag('count')}>{count}</dd></div>
   <div><dt>Full value</dt><dd {...totalTag('gross')}>{currency+' '+formatForecastAmount(gross,currency,locale)}</dd></div>
   <div><dt>Weighted value</dt><dd {...totalTag('weighted')}>{currency+' '+formatForecastAmount(weighted,currency,locale)}</dd></div>
  </dl>
 );
}

export default function SalesForecast({opportunities,stages}){
 const [month,setMonth]=useState('');
 const {locale,terms}=useWording();
 const one=lower(terms.opportunity.singular),many=lower(terms.opportunity.plural);
 const monthLabel=new Intl.DateTimeFormat(locale,{month:'long',year:'numeric',timeZone:'UTC'});
 const result=openForecast(opportunities,month);
 const groups=stages===undefined?[]:stageForecast(opportunities,stages,month);
 if(!result||!groups)return <p role="status" className="prod-notice">Forecast unavailable. Reload the board to check the {one} details.</p>;
 const {months,rows}=result;
 // Keep the selected month visible when its last opportunity closes.
 if(month&&!months.includes(month))months.push(month);
 return <section className="sales-forecast" aria-label={`Open ${one} forecast`}>
  <div className="sales-forecast-heading">
   <div><h2>Open {one} forecast</h2>
    <p>Weighted value uses each {one}’s amount and probability.</p>
   </div>
   {months.length>0?<label>Close month
    <select name="forecastMonth" value={month} onChange={event=>setMonth(event.target.value)}>
     <option value="">All months</option>
     {months.map(key=><option key={key} value={key}>{monthLabel.format(new Date(key+'-01'))}</option>)}
    </select>
   </label>:null}
  </div>
  <div role="status" aria-atomic="true">
   {rows.length?<ForecastRows rows={rows}/>:<p>{month?`No open ${many} close this month.`:`No open ${many} to forecast.`}</p>}
  </div>
  {groups.length?<details className="sales-forecast-stages">
   <summary>Forecast by stage</summary>
   <p>Each stage’s weighted value is rounded separately. Their sum can differ from the total by one or more minor units of the currency.</p>
   {groups.map(({stageId,name,rows})=>
    <div key={stageId} data-forecast-stage={stageId} role="group" aria-labelledby={'forecast-stage-'+stageId}>
     <strong id={'forecast-stage-'+stageId}>{name}</strong>
     <ForecastRows rows={rows} stage/>
    </div>
   )}
  </details>:null}
 </section>;
}
