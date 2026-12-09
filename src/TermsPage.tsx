import { ChevronRight, Headset } from 'lucide-react'
import LegalPageNav, { type LegalSection } from './LegalPageNav'
import PublicSiteFooter from './PublicSiteFooter'
import PublicSiteHeader from './PublicSiteHeader'

const supportUrl = `https://wa.me/558532185888?text=${encodeURIComponent('Olá! Venho do e-commerce da Ômega Distribuidora e preciso de atendimento.')}`
const sections: LegalSection[] = [
  { id: 'sobre', label: 'Sobre a loja' },
  { id: 'cadastro', label: 'Cadastro e acesso' },
  { id: 'produtos', label: 'Produtos, preços e ofertas' },
  { id: 'pedidos', label: 'Pedidos e pagamento' },
  { id: 'entrega', label: 'Entrega' },
  { id: 'cancelamentos', label: 'Cancelamentos, trocas e devoluções' },
  { id: 'uso', label: 'Uso responsável da loja' },
  { id: 'privacidade', label: 'Privacidade' },
  { id: 'atendimento', label: 'Atendimento' },
  { id: 'atualizacoes', label: 'Atualizações destes termos' },
]

export default function TermsPage() {
  document.title = 'Termos de Uso | Ômega Distribuidora'

  return <div className="app-shell content-page privacy-page">
    <PublicSiteHeader />
    <main>
      <nav className="legal-breadcrumb container" aria-label="Navegação estrutural"><a href="/">Início</a><ChevronRight size={16} /><span aria-current="page">Termos de Uso</span></nav>
      <section className="privacy-hero">
        <div className="container">
          <span className="privacy-hero-icon"><img src="/assets/legal-terms-icon.png" alt="" /></span>
          <div>
            <h1>Termos de Uso</h1>
            <p>Conheça as condições para usar a loja, consultar produtos e fazer pedidos com a Ômega Distribuidora.</p>
            <small>Última atualização: 4 de dezembro de 2026</small>
          </div>
        </div>
      </section>

      <div className="container privacy-layout">
        <LegalPageNav sections={sections} title="Termos de Uso" />

        <article className="privacy-content">
          <section id="sobre">
            <h2>1. Sobre a loja</h2>
            <p>Esta loja é operada pela <strong>Ômega Distribuidora de Alimentos Ltda.</strong>, CNPJ nº 41.600.131/0001-97. Ela permite consultar produtos e condições comerciais, enviar pedidos e acompanhar compras feitas com a Ômega.</p>
            <p>Atendemos clientes no estado do Ceará. Se você tiver dúvidas sobre o atendimento à sua região, fale com a nossa equipe antes de concluir o pedido.</p>
          </section>

          <section id="cadastro">
            <h2>2. Cadastro e acesso</h2>
            <p>Você pode navegar pela loja sem uma conta. Para consultar seus preços e fazer pedidos, é necessário entrar com sua conta e ter o cadastro aprovado pela Ômega. Um cadastro em análise permite conhecer os produtos, mas ainda não libera compras.</p>
            <p>Informe dados corretos e atualizados. Sua senha é pessoal: não a compartilhe e avise nossa equipe se perceber algum uso indevido da sua conta.</p>
          </section>

          <section id="produtos">
            <h2>3. Produtos, preços e ofertas</h2>
            <p>As imagens ajudam a identificar os produtos. Confira sempre o nome, a apresentação e as informações mostradas na página do item antes de comprar.</p>
            <p>Os preços e as condições de pagamento podem variar conforme o seu cadastro e a condição comercial disponível. Ofertas, campanhas e cupons seguem as regras, o período de validade e os produtos indicados em cada ação. O valor final é apresentado antes da confirmação do pedido.</p>
            <p>As quantidades de compra respeitam o mínimo ou a embalagem exigida para cada produto. A disponibilidade pode mudar; por isso, os itens do carrinho são conferidos novamente durante a compra.</p>
          </section>

          <section id="pedidos">
            <h2>4. Pedidos e pagamento</h2>
            <p>Antes de confirmar, revise os produtos, as quantidades, o endereço, a condição de pagamento e o valor total. Ao enviar o pedido, você pode acompanhar suas etapas na área <strong>Meus pedidos</strong>.</p>
            <p>A conclusão da compra depende das condições comerciais disponíveis para o seu cadastro, incluindo pedido mínimo, crédito e disponibilidade dos produtos. Se houver algum impedimento, a loja avisará durante a finalização ou nossa equipe entrará em contato.</p>
          </section>

          <section id="entrega">
            <h2>5. Entrega</h2>
            <p>A entrega é feita no endereço informado para o pedido, dentro da área atendida pela Ômega. As informações de entrega e eventual previsão são apresentadas durante a compra ou no acompanhamento do pedido. Avise nossa equipe se identificar algum problema com o endereço ou com a entrega.</p>
          </section>

          <section id="cancelamentos">
            <h2>6. Cancelamentos, trocas e devoluções</h2>
            <p>Quando o pedido ainda permitir cancelamento pela loja, a opção aparecerá em <strong>Meus pedidos</strong>. Se ela não estiver disponível, entre em contato com nossa equipe para verificar o que pode ser feito conforme a etapa do pedido.</p>
            <p>Para solicitar troca ou devolução, fale conosco e informe o pedido e o motivo da solicitação. Cada situação será analisada conforme as condições da compra e os direitos previstos na legislação aplicável.</p>
          </section>

          <section id="uso">
            <h2>7. Uso responsável da loja</h2>
            <p>Use a loja para consultar produtos e realizar compras legítimas. Não utilize a conta de outra pessoa nem forneça informações falsas. Podemos suspender o acesso quando houver indícios de uso indevido, preservando o atendimento necessário para esclarecer a situação.</p>
          </section>

          <section id="privacidade">
            <h2>8. Privacidade</h2>
            <p>As informações sobre o uso e a proteção dos seus dados pessoais estão na nossa <a href="/privacidade">Política de Privacidade</a>.</p>
          </section>

          <section id="atendimento" className="privacy-contact">
            <span><Headset /></span>
            <div>
              <h2>9. Atendimento</h2>
              <p>Se precisar de ajuda com sua conta, um produto, pedido, entrega, cancelamento, troca ou devolução, fale com a equipe da Ômega Distribuidora.</p>
              <a href={supportUrl} target="_blank" rel="noopener noreferrer">Falar com a Ômega</a>
            </div>
          </section>

          <section id="atualizacoes">
            <h2>10. Atualizações destes termos</h2>
            <p>Estes termos podem ser atualizados para acompanhar mudanças na loja ou nas condições de atendimento. A versão vigente e sua data de atualização estarão disponíveis nesta página. Seus direitos previstos em lei continuam respeitados.</p>
          </section>
        </article>
      </div>
    </main>
    <PublicSiteFooter />
  </div>
}
