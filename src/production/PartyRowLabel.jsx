import React from 'react';
import PartyAvatar from './PartyAvatar.jsx';
import './PartyRowLabel.css';

export {default as PartyAvatar,partyInitials} from './PartyAvatar.jsx';

// Contents of one row in the people list. The avatar is decorative: the row's name stays the person's name and type.
export default function PartyRowLabel({party,kind}){
 // A reversed import already says so in the kind line.
 const note=!party.importRetiredAt&&party.status&&party.status!=='active'?party.status:'';
 return <>
  <PartyAvatar party={party}/>
  <span className="party-row-text"><strong>{party.displayName}</strong><small>{kind}</small></span>
  {note?<span className="party-row-status">{note}</span>:null}
 </>;
}
