export const copilotSourceAt = '2026-12-07T00:00:00.000Z'
export function copilotAcceptedResult() {
  return { jd_text: '合成原 JD', resume_context: '合成原简历输入', profile: { weak_points: [{ point: '并发证据' }] },
    company_report: JSON.stringify({ company_name: '合成公司', main_business: '', interviewer_mindset: '', how_to_reference: '', interview_style: '', culture_notes: '', tech_stack: [], common_focus_areas: [], sources: [] }),
    jd_analysis: { role_title: '合成岗位', seniority: 'mid', required_skills: [{ skill: '并发', weight: 'core', jd_evidence: '原 JD' }], likely_question_dimensions: [{ dimension: '项目', skills: ['并发'], estimated_proportion: 1 }], key_phrases: [] },
    fit_report: { overall_fit: 0, coach_brief: '', highlights: [], gaps: [], talking_points: [] },
    question_strategy_tree: { root_nodes: ['root'], nodes: { root: { id: 'root', topic: '项目', sample_questions: ['原题目'], intent: 'technical', depth: 0, risk_level: 'safe', children: [], recommended_points: [] } }, phase_order: ['technical'] },
    risk_map: [], risk_summary: '', prep_hints: [] }
}
