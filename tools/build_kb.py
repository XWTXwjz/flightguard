# -*- coding: utf-8 -*-
"""从 AgentArts 知识库的分条 markdown 抽取条文，生成前端可用的 clauses.json。

用法：python tools/build_kb.py
输入：../agentarts-deploy/kb_md4/*.md
输出：data/clauses.json
"""
import io, json, os, re

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KB = os.path.join(os.path.dirname(BASE), 'agentarts-deploy', 'kb_md4')
OUT = os.path.join(BASE, 'data', 'clauses.json')

DOCS = [
    ('中华人民共和国民用航空法（2025年修订）.md', '中华人民共和国民用航空法', '民航法', '法律'),
    ('中华人民共和国民法典.md', '中华人民共和国民法典', '民法典', '法律'),
    ('中华人民共和国消费者权益保护法.md', '中华人民共和国消费者权益保护法', '消保法', '法律'),
    ('中华人民共和国消费者权益保护法实施条例.md', '消费者权益保护法实施条例', '消保条例', '行政法规'),
    ('公共航空运输旅客服务管理规定（交通运输部令2021年第3号）.md', '公共航空运输旅客服务管理规定', '旅客服务规定', '部门规章'),
    ('航班正常管理规定（交通运输部令2016年第56号）.md', '航班正常管理规定', '航班正常规定', '部门规章'),
    ('国内航空运输承运人赔偿责任限额规定（民航总局令第164号）.md', '国内航空运输承运人赔偿责任限额规定', '赔偿限额规定', '部门规章'),
    ('中国民用航空旅客、行李国内运输规则（民航总局令第49号）.md', '中国民用航空旅客、行李国内运输规则', '国内运输规则', '部门规章'),
    ('统一国际航空运输某些规则的公约（1999年蒙特利尔公约）.md', '统一国际航空运输某些规则的公约（1999年蒙特利尔公约）', '蒙特利尔公约', '国际条约'),
    ('中华人民共和国电子商务法.md', '中华人民共和国电子商务法', '电子商务法', '法律'),
    ('残疾人航空运输管理办法.md', '残疾人航空运输管理办法', '残疾人航空运输办法', '部门规章'),
    ('最高人民法院关于适用《民法典》合同编通则若干问题的解释.md', '最高人民法院关于适用《民法典》合同编通则若干问题的解释', '合同编通则解释', '司法解释'),
]

# 民法典只保留与运输/旅客纠纷相关的条目，避免整本 1260 条拖慢首屏
CIVIL_KEYS = ['运输', '旅客', '承运', '行李', '格式条款', '提示', '说明', '违约责任', '损害赔偿',
              '人身损害', '财产损失', '免责', '不可抗力', '旅客', '合同解除', '标的', '价款',
              '肖像', '名誉', '隐私', '个人信息', '安全保障', '救助']

ART_RE = re.compile(r'^##\s+(第[^\n（(]{1,12}条)[^\n]*\n+(.*?)(?=\n##\s|\Z)', re.S | re.M)


def clean(txt):
    txt = re.sub(r'\n{2,}', '\n', txt).strip()
    txt = re.sub(r'[ \t]+', '', txt)
    return txt


def main():
    docs, items = [], []
    for fn, name, short, level in DOCS:
        path = os.path.join(KB, fn)
        if not os.path.exists(path):
            print('MISS', fn)
            continue
        raw = io.open(path, encoding='utf-8').read()
        arts = ART_RE.findall(raw)
        kept = 0
        di = len(docs)
        for art, body in arts:
            art = art.strip()
            body = clean(body)
            if len(body) < 12:
                continue
            if short == '民法典' and not any(k in body for k in CIVIL_KEYS):
                continue
            if len(body) > 420:
                body = body[:418] + '…'
            items.append({'d': di, 'a': art, 't': body})
            kept += 1
        docs.append({'name': name, 'short': short, 'level': level, 'n': kept})
        print(f'{short:14s} {kept:4d} 条')

    data = {'v': 1, 'docs': docs, 'items': items}
    raw = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    io.open(OUT, 'w', encoding='utf-8').write(raw)
    print('TOTAL', sum(d['n'] for d in docs), '条 |', round(len(raw.encode()) / 1024, 1), 'KB')


if __name__ == '__main__':
    main()
