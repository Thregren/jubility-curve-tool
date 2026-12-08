// 评级星标随程序发布，生成离线报告时再转成 data URI。
import fs from 'node:fs';
import path from 'node:path';

export const GRADE_ORDER = [9, 8, 7, 6, 5, 4, 3, 2, 1];
export const GRADE_NAME = { 9: 'EXC', 8: 'SSS', 7: 'SS', 6: 'S', 5: 'A', 4: 'B', 3: 'C', 2: 'D', 1: 'E' };

export function loadGradeIcons({ root = path.resolve(import.meta.dirname, '..') } = {}) {
  const byGrade = new Map();
  for (const grade of GRADE_ORDER) {
    try {
      const png = fs.readFileSync(path.join(root, 'assets', 'grades', grade + '.png'));
      if (png.length) byGrade.set(grade, { uri: 'data:image/png;base64,' + png.toString('base64') });
    } catch { /* 缺少资源时由报告显示评级文字 */ }
  }
  return { byGrade };
}

// player_info.gradeStat 统计的是谱面。E 局数由报告从游玩快照单独取得。
export function gradeRows(profile) {
  const counts = new Map((profile?.grades || []).map((g) => [Number(g.grade), Number(g.count) || 0]));
  const grades = GRADE_ORDER.filter((grade) => grade !== 1);
  const total = grades.reduce((sum, grade) => sum + (counts.get(grade) || 0), 0);
  return grades.map((grade) => {
    const count = counts.get(grade) || 0;
    return {
      grade, name: GRADE_NAME[grade], count, total,
      share: total ? Math.round((count / total) * 1000) / 10 : 0,
    };
  });
}
