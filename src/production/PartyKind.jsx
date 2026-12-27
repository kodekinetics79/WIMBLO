import React from 'react';
import {useWording} from './wording.jsx';

// The workspace's own word for a record's type, such as "Person" or "Company".
export default function PartyKind({partyType}){
 const {terms}=useWording();
 return <span className="record-type">{terms[partyType]?.singular??partyType}</span>;
}
