#!/usr/bin/env python3
"""Send a prompt plus out/code.txt to the xAI chat completions API; write out/answer.md, out/model.txt, out/usage.json.

Env: XAI_API_KEY (required), PROMPT_FILE (required), MODEL (optional; when empty, the newest model whose id
starts with 'grok-' and contains 'reasoning' but not 'non-reasoning' is taken from /v1/models).
"""
import json
import os
import sys
import urllib.error
import urllib.request

API = 'https://api.x.ai/v1'


def call(path, body=None):
    req = urllib.request.Request(
        API + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Authorization': 'Bearer ' + os.environ['XAI_API_KEY'], 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(req, timeout=1500) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit(f'xAI API {path}: HTTP {e.code}: {e.read().decode(errors="replace")[:2000]}')


def pick_model():
    ids = [m['id'] for m in call('/models').get('data', [])]
    print('models available:', ' '.join(sorted(ids)))
    good = [i for i in ids if i.startswith('grok-') and 'reasoning' in i and 'non-reasoning' not in i]
    if not good:
        good = [i for i in ids if i.startswith('grok-')]
    if not good:
        sys.exit('no grok model is available to this key')
    return sorted(good)[-1]


def main():
    if not os.environ.get('XAI_API_KEY'):
        sys.exit('XAI_API_KEY secret is not set')
    prompt = open(os.environ['PROMPT_FILE'], encoding='utf-8').read()
    code = open('out/code.txt', encoding='utf-8', errors='replace').read()
    model = os.environ.get('MODEL') or pick_model()
    text = prompt.rstrip() + '\n\n----- CODE -----\n' + code
    open('out/prompt-sent.txt', 'w', encoding='utf-8').write(text)
    res = call('/chat/completions', {'model': model, 'messages': [{'role': 'user', 'content': text}]})
    answer = res['choices'][0]['message'].get('content') or ''
    open('out/answer.md', 'w', encoding='utf-8').write(answer)
    open('out/model.txt', 'w').write(res.get('model', model))
    json.dump(res.get('usage', {}), open('out/usage.json', 'w'), indent=1)
    print('model', res.get('model', model), 'usage', json.dumps(res.get('usage', {})))
    print('answer bytes', len(answer.encode()))


if __name__ == '__main__':
    main()
