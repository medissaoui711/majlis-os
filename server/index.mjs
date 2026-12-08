import express from 'express';
const app=express(); app.use(express.json());
app.get('/api/health',(_req,res)=>res.json({ok:true,app:'majlis-os',councils:{marketing:8,security:12}}));
app.get('/api/councils',(_req,res)=>res.json({marketing:['Chief of Staff','Researcher','Strategist','Copywriter','Designer','Media Buyer','Sales','Support'],security:['Chief Security Architect','Vibe Coding Security','Application Security','Ethical Penetration Tester','Red Team','Blue Team','API Security','Cloud & Infra','DevSecOps & Supply Chain','AI & LLM Security','OWASP Auditor','Risk & Remediation']}));
app.post('/api/review', (req,res)=>{
 const {project,stack}=req.body||{};
 // Phase 2 distribution: pick experts by stack — placeholder logic, Chief decides
 const experts=['Chief Security Architect','Vibe Coding Security','Application Security','API Security','OWASP Auditor','Risk & Remediation'];
 if(stack?.includes('ai')) experts.push('AI & LLM Security');
 res.json({project:project||'unnamed',phase:'intake',experts,gate:'Approve / Discard required before pentest/deploy',note:'No single expert issues final verdict.'});
});
const PORT=process.env.PORT||4181; app.listen(PORT,()=>console.log('Majlis OS on '+PORT));
