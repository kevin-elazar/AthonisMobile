"""Atualiza o Poster_Athonis.pptx (versão de 02/12/2026) sem precisar do template."""
import copy
import io
import sys

import qrcode
from lxml import etree
from pptx import Presentation
from pptx.oxml.ns import qn
from pptx.util import Cm

SRC, OUT = sys.argv[1], sys.argv[2]
prs = Presentation(SRC)
slide = prs.slides[0]


def by_text(prefix):
    for sh in slide.shapes:
        if sh.has_text_frame and sh.text_frame.text.strip().startswith(prefix):
            return sh
    raise KeyError(prefix)


def set_paragraphs(shape, paragraphs):
    """Reescreve mantendo o formato do 1º parágrafo e do 1º trecho de cada tipo (negrito/normal)."""
    tx = shape.text_frame._txBody
    ps = tx.findall(qn("a:p"))
    base_p = copy.deepcopy(ps[0])
    runs = [r for p in ps for r in p.findall(qn("a:r"))]
    base_r = copy.deepcopy(runs[0])
    bullet_p = next((copy.deepcopy(p) for p in ps
                     if p.find(qn("a:pPr")) is not None and p.find(qn("a:pPr")).find(qn("a:buChar")) is not None),
                    None)
    plain_p = next((copy.deepcopy(p) for p in ps
                    if p.find(qn("a:pPr")) is None or p.find(qn("a:pPr")).find(qn("a:buChar")) is None), base_p)
    for p in ps:
        tx.remove(p)
    for item in paragraphs:
        is_bullet, parts = item
        p = copy.deepcopy(bullet_p if is_bullet and bullet_p is not None else plain_p)
        for child in list(p):
            if child.tag != qn("a:pPr"):
                p.remove(child)
        for text, bold in parts:
            r = copy.deepcopy(base_r)
            rPr = r.find(qn("a:rPr"))
            for hl in rPr.findall(qn("a:highlight")):
                rPr.remove(hl)
            rPr.set("b", "1" if bold else "0")
            r.find(qn("a:t")).text = text
            p.append(r)
        tx.append(p)


B = lambda t: (t, True)  # noqa: E731
N = lambda t: (t, False)  # noqa: E731

# ---- Desenvolvimento
set_paragraphs(by_text("App (React Native"), [
    (True, [B("App (React Native + Expo): "), N("rotas do dia, navegação pelo Google Maps, chegada, "
            "entrega e não entrega com motivo; GPS a cada 15 s ou 50 m durante a rota, também com o app fechado.")]),
    (True, [B("Offline first: "), N("cada ação vai primeiro para o SQLite do aparelho e sobe por uma fila "
            "com identificador único: nada se perde, duplica ou chega fora de ordem.")]),
    (True, [B("API NestJS + PostgreSQL: "), N("endereços geocodificados (com cache), rota otimizada pelo Google "
            "e planejado × executado calculado ao encerrar a rota.")]),
    (True, [B("Painel Next.js: "), N("acompanhamento ao vivo, percurso no mapa e tentativas de entrega de cada pedido.")]),
    (True, [B("LGPD: "), N("tela de consentimento antes da permissão de localização e política pública.")]),
    (False, [N("Os principais casos de uso estão na Figura 1.")]),
])

# ---- Resultados
set_paragraphs(by_text("v1.0.1 em produção"), [
    (True, [B("Em produção: "), N("app v1.0.7 (APK), API v1.0.6 e painel v1.0.5 em athonis.seletohub.cloud, "
            "com HTTPS e ambientes de staging e produção.")]),
    (True, [B("Qualidade: "), N("CI em todo commit (lint, tipos, testes e SonarCloud). Backend com 294 "
            "testes (82% de cobertura), painel com 202 e app com 197, focados na fila offline, no GPS "
            "em segundo plano e no cálculo planejado × executado.")]),
    (True, [B("Validação: "), N("dia de operação completo em produção — rotas otimizadas, entregas, ocorrências, "
            "um pedido com três tentativas e GPS enviado com o app fechado — apresentado na prova de autoria.")]),
    (False, [N("A Figura 3 mostra uma parada no app e o painel de indicadores (dados de demonstração).")]),
])

# ---- Texto da Figura 4 (ociosidade explicada)
set_paragraphs(by_text("Por rota, o painel"), [
    (False, [N("Por rota, o painel compara distância e duração planejadas × reais, atraso na chegada, paradas "
               "fora de ordem e tempo ocioso (parado mais de 2 min num raio de 30 m, fora das entregas). "
               "A Figura 4 leva ao aplicativo e à documentação.")]),
])

# ---- Arquitetura: Google também geocodifica
for sh in slide.shapes:
    if sh.has_text_frame and sh.text_frame.text.startswith("Google Maps"):
        ps = sh.text_frame.paragraphs
        ps[1].runs[0].text = "Optimization · Geocoding"

# ---- QR codes regenerados (links conferidos em 02/12/2026)
QRS = {
    "https://github.com/kevin-elazar/AthonisMobile/releases/latest": None,
    "https://github.com/kevin-elazar/AthonisMobile/wiki": None,
}
pics = sorted([sh for sh in slide.shapes if sh.shape_type == 13 and abs(sh.width - Cm(10.0)) < Cm(0.3)],
              key=lambda s: s.left)
assert len(pics) == 2, f"esperava 2 QR codes, achei {len(pics)}"
for pic, url in zip(pics, QRS):
    img = qrcode.make(url, box_size=20, border=1)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    buf.seek(0)
    left, top, width = pic.left, pic.top, pic.width
    pic._element.getparent().remove(pic._element)
    slide.shapes.add_picture(buf, left, top, width=width)

prs.save(OUT)
print("salvo", OUT)
