# FAB Library Manager — v0.9.1

Extensão experimental para Chrome e Edge. Analisa resultados gratuitos da Fab, mantém uma fila local, sincroniza a biblioteca da conta e inclui uma rotina de aquisição automática para produtos cuja licença atual seja comprovadamente gratuita.

## O que mudou na versão 0.9.1

- Corrigido o botão Parar: se uma solicitação de inclusão já foi enviada, a extensão continua consultando o estado da conta para reconciliar aquele produto e só então interrompe a fila. Se a parada ocorrer antes do POST, nenhum pedido será enviado.
- Criado um estado persistente por tentativa (`submitted`, `awaiting_confirmation`, `confirmed` ou `rejected`) para distinguir solicitações concluídas de respostas ambíguas.
- Respostas de rede/timeout/servidor que podem ter chegado à Fab são reconciliadas sem repetir cegamente o POST.
- Tentativas ambíguas recuperadas após recarga são verificadas novamente e não são reenviadas automaticamente.
- Respostas HTTP de rejeição passam a preservar o status para diferenciar recusas explícitas de resultados incertos. Erros 429 respeitam `Retry-After`.
- O identificador único da execução evita contar o mesmo produto duas vezes e permite separar o total da fila do total confirmado na execução atual. Reconciliações de tentativas de uma execução antiga são classificadas como itens já pertencentes à biblioteca, não como novas aquisições da execução atual.
- O painel passa a exibir o estado e a etapa da execução atual, além de um histórico local das oito atividades mais recentes (sucessos, avisos e falhas), exportado no relatório JSON.
- Um bloqueio entre guias (Web Locks) garante que apenas uma guia execute aquisições por vez; outras guias aguardam e podem assumir se a guia ativa for fechada.
- A sincronização da biblioteca persiste os cursores já percorridos e o total bruto de registros, melhorando a prevenção de loops quando retomada.
- As alterações preservam as chaves locais da versão anterior e migram tentativas da 0.9.0 que ficaram sem estado explícito.

## O que já fazia a versão 0.9.0

- Substituída a tentativa anterior de clicar em botões da página por uma solicitação autenticada à rota interna que a própria Fab utiliza para adicionar um produto à biblioteca.
- A aquisição usa `POST /i/listings/{uid}/add-to-library` com `offer_id` em `FormData`.
- Antes do POST, consulta `GET /i/users/me/listings-states?listing_ids={uid}` e verifica que o produto ainda não está adquirido.
- Depois do POST, consulta novamente o estado da conta. O item só é contado como adquirido automaticamente quando a Fab confirma `acquired=true` ou um entitlement associado.
- A leitura do estado de propriedade reconhece que a resposta da rota plural pode ser esparsa: quando a consulta retorna HTTP 200 e não contém o UID solicitado, o produto é tratado como ainda não adquirido. Se houver uma linha para o UID, ela precisa conter um estado interpretável.
- A seleção de licença aceita `offerId` e os campos alternativos `offer_id` / `id`, mas exige evidência explícita de preço atual igual a zero.
- A leitura de preço trata valores numéricos, strings de zero e valores monetários estruturados.
- A confirmação de propriedade aguarda até oito consultas com intervalo progressivo, para acomodar atraso de atualização da biblioteca.
- Se o navegador recarregar após um POST sem confirmação, a extensão consulta a propriedade e não repete o mesmo POST dentro da mesma execução; exige uma nova iniciação manual se o estado continuar ambíguo.
- O intervalo entre produtos processados permanece em **2,5 segundos**.
- O diagnóstico é somente leitura: consulta sessão, estado de propriedade, licenças e preço, sem enviar pedido de aquisição.
- Erros de login, CSRF, bloqueio, rate limit, EULA ou resposta inesperada pausam a execução. Não há repetição cega do POST.

## Fluxo de aquisição

1. Faça login no site Fab no mesmo perfil do Chrome/Edge.
2. Abra a pesquisa filtrada pelos produtos gratuitos e pelo vendedor desejado.
3. Clique em **Analisar mais produtos** para montar a fila.
4. Execute **Diagnóstico de aquisição (sem adicionar)**. Esse botão apenas lê dados e não adiciona nenhum produto.
5. Confira a mensagem do diagnóstico no painel.
6. Se o diagnóstico confirmar sessão, preço zero e estado de propriedade, execute **Iniciar aquisição automática**. O limite inicial é de 5 itens; use 0 para todos os pendentes apenas depois de validar o primeiro lote.
7. A extensão verifica a propriedade, confirma novamente o preço, envia uma única solicitação de inclusão e consulta a biblioteca para confirmar o resultado.
8. Se surgir EULA, consentimento, verificação ou bloqueio, a execução pausa. Leia e conclua qualquer aceite diretamente no site Fab; o gerenciador não aceita termos por você.
9. Use **Parar aquisição automática** para interromper o processamento.
10. Após o lote, clique em **Sincronizar biblioteca real** para atualizar a contagem integral da sua biblioteca.

## Regras de segurança

- **Somente grátis:** nenhuma solicitação de aquisição é enviada sem uma licença com preço atual explicitamente igual a zero.
- **Sem compra:** não usa carrinho, checkout, pagamento ou produtos pagos.
- **Sem aceite automático de licença:** o usuário precisa ler e aceitar qualquer EULA/consentimento exigido.
- **Sem contorno de segurança:** não automatiza CAPTCHA, login, autenticação, bloqueios ou limites de requisição.
- **Sem repetição cega:** se o POST tiver resposta ambígua ou timeout, a extensão consulta a propriedade antes de considerar qualquer nova tentativa. Se não conseguir confirmar, pausa.
- **Sessão e privacidade:** o repositório não contém cookies, tokens de sessão, senhas ou identificadores da sua conta. Para funcionar, a extensão utiliza a sessão que já está autenticada no navegador: o navegador anexa os cookies nas requisições destinadas ao próprio domínio Fab (`credentials: include`), e o script lê o token CSRF disponibilizado pela Fab para enviá-lo no cabeçalho das requisições à própria Fab. Na inspeção estática desta versão, não foram encontradas chamadas a servidores de terceiros.
- **Armazenamento local:** fila, metadados dos produtos, progresso, posição do painel e histórico ficam no `localStorage` do site Fab no seu navegador. O backup JSON exportado pode conter títulos, IDs e URLs de produtos; revise-o antes de compartilhar.
- **Intervalo:** aguarda 2,5 segundos entre o processamento dos produtos. A verificação pós-aquisição pode demorar mais.

## Limitação técnica e termos

A rota de inclusão e algumas rotas de estado são endpoints internos do site Fab, não uma API pública documentada para aquisição em lote. Elas podem mudar, exigir confirmação adicional ou ser limitadas pela Fab. A existência desses endpoints não constitui garantia de suporte nem autorização da Epic para automação. A publicação deste código não representa aprovação da Fab/Epic nem elimina o risco de restrições da conta. Verifique os termos aplicáveis antes de utilizar a aquisição automática. Se a Fab responder com 401, 403, 429, CAPTCHA, EULA ou verificação adicional, a extensão interrompe o lote e não tenta contornar a resposta.

Referências úteis:
- Fonte pública que descreve o fluxo de catálogo, estados adquiridos, detalhes de licenças e POST de inclusão: https://greasyfork.org/en/scripts/534044-fab-free-asset-getter/code
- Outro exemplo público do POST multipart com `offer_id`: https://greasyfork.org/pt-BR/scripts/534044-fab-free-asset-getter/code
- Documentação Fab sobre aquisição e download: https://dev.epicgames.com/documentation/fab/purchasing-and-downloading-assets-in-fab

## Instalação / atualização

1. Extraia o ZIP para uma pasta fixa.
2. Abra `chrome://extensions` no Chrome ou `edge://extensions` no Edge.
3. Ative **Modo do desenvolvedor**.
4. Remova a versão anterior ou substitua a pasta carregada e clique em **Recarregar**.
5. Para uma instalação nova, clique em **Carregar sem compactação** e selecione `FAB_Library_Manager_v0_9_1`.
6. Atualize a página da Fab.

Mantenha o mesmo perfil do navegador e não limpe os dados do site Fab para preservar a fila local. Antes de uma atualização importante, use **Exportar JSON** para guardar um backup da fila. Tentativas anteriores sem confirmação são migradas como pendentes de reconciliação; a extensão não repete automaticamente pedidos potencialmente já recebidos pela Fab. Confirme o item diretamente na Fab e use as marcações manuais do painel quando necessário.

## Projeto independente

Não afiliado, patrocinado ou aprovado pela Epic Games. Software experimental, fornecido sem garantia. As rotas internas podem mudar e o funcionamento real precisa ser validado em uma sessão Fab autenticada.
