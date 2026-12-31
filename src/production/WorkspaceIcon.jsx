import React from 'react';
import {
 PanelsTopLeft,UsersRound,ListFilter,ChartNoAxesCombined,HeartHandshake,Landmark,Headset,
 CreditCard,Contact,Megaphone,CalendarDays,HandHeart,ClipboardList,ChartColumn,History,
 Settings,ShieldCheck,MailPlus,Search,Menu,ChevronRight,ArrowRight,Building2,Lightbulb,Plus,X,PanelLeftClose,PanelLeftOpen,Sparkles,MessageSquare
} from 'lucide-react';

const icons={
 close:X,collapse:PanelLeftClose,expand:PanelLeftOpen,add:Plus,home:PanelsTopLeft,people:UsersRound,directory:ListFilter,sales:ChartNoAxesCombined,
 fundraising:HeartHandshake,grants:Landmark,service:Headset,payments:CreditCard,membership:Contact,
 marketing:Megaphone,events:CalendarDays,volunteer:HandHeart,work:ClipboardList,reports:ChartColumn,
 audit:History,security:ShieldCheck,settings:Settings,'accept-invitation':MailPlus,search:Search,menu:Menu,
 next:ChevronRight,open:ArrowRight,organization:Building2,intelligence:Lightbulb,'ai-help':Sparkles,texts:MessageSquare
};

export default function WorkspaceIcon({name,size=17}){
 const Glyph=icons[name];
 return Glyph?<Glyph size={size} strokeWidth={1.75} aria-hidden="true" focusable="false"/>:null;
}
