# Changelog

## 0.9.1
- Corrigido o fluxo de parada para terminar a reconciliação do produto cujo POST já possa ter sido enviado, sem iniciar outro produto.
- Separados os estados de execução: `complete`, `stopped` e `paused`; antes, a rotina de parada podia sobrescrever um status de conclusão/pausa.
- Persistido o estado de tentativa por produto para impedir POST duplicado após timeout ou recarga.
- Reconciliadas tentativas antigas da v0.9.0 sem estado explícito.
- Contador por execução agora usa ID único, lista de UIDs e marcador no item para evitar dupla contagem inclusive após uma retomada.
- Exibidos no painel o estado, o progresso e a etapa da execução atual, com histórico local das últimas 40 atividades (oito visíveis no painel e todas exportadas em JSON).
- Persistido histórico de cursores e total bruto de registros durante sincronização da biblioteca.
- Preservadas as chaves de armazenamento da fila e da biblioteca.

## 0.9.0
- Corrigido o fluxo de aquisição para usar a rota interna de inclusão da Fab com `offer_id`.
- Tornada mais robusta a detecção de preço zero e a seleção de licenças.
- Adicionado fallback para a consulta individual do estado adquirido.
- Estendida a confirmação pós-inclusão, sem repetir cegamente solicitações.
- Melhorado o diagnóstico de aquisição sem realizar POST.
- Mantido o intervalo de 2,5 segundos entre produtos processados.
- Proteção contra repetição automática após recarga quando uma solicitação anterior ainda não foi confirmada.
