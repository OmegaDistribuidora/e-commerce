import { ChevronRight, MessageCircle } from 'lucide-react'
import LegalPageNav, { type LegalSection } from './LegalPageNav'
import PublicSiteFooter from './PublicSiteFooter'
import PublicSiteHeader from './PublicSiteHeader'

const privacyWhatsappUrl = `https://wa.me/558532185888?text=${encodeURIComponent('Olá! Gostaria de falar com a Ômega Distribuidora sobre privacidade e meus dados pessoais.')}`
const sections: LegalSection[] = [
  { id: 'responsavel', label: 'Quem cuida dos seus dados' },
  { id: 'dados', label: 'Quais dados utilizamos' },
  { id: 'finalidades', label: 'Para que usamos esses dados' },
  { id: 'compartilhamento', label: 'Compartilhamento dos dados' },
  { id: 'protecao', label: 'Como protegemos seus dados' },
  { id: 'retencao', label: 'Por quanto tempo mantemos os dados' },
  { id: 'cookies', label: 'Cookies e armazenamento' },
  { id: 'direitos', label: 'Seus direitos' },
  { id: 'contato', label: 'Fale conosco' },
  { id: 'atualizacoes', label: 'Atualizações da política' },
]

export default function PrivacyPage() {
  document.title = 'Política de Privacidade | Ômega Distribuidora'

  return <div className="app-shell content-page privacy-page">
    <PublicSiteHeader active="privacy" />
    <main>
      <nav className="legal-breadcrumb container" aria-label="Navegação estrutural"><a href="/">Início</a><ChevronRight size={16} /><span aria-current="page">Política de Privacidade</span></nav>
      <section className="privacy-hero">
        <div className="container">
          <span className="privacy-hero-icon"><img src="/assets/legal-privacy-icon.png" alt="" /></span>
          <div>
            <h1>Política de Privacidade</h1>
            <p>Esta política explica, de forma simples, como utilizamos e protegemos os dados necessários para prestar nossos serviços.</p>
            <small>Última atualização: 10 de dezembro de 2026</small>
          </div>
        </div>
      </section>

      <div className="container privacy-layout">
        <LegalPageNav sections={sections} title="Política de Privacidade" />

        <article className="privacy-content">
          <section id="responsavel">
            <h2>1. Quem cuida dos seus dados</h2>
            <p>A responsável pelo tratamento dos dados neste e-commerce é a <strong>Ômega Distribuidora de Alimentos Ltda.</strong>, inscrita no CNPJ nº 41.600.131/0001-97.</p>
          </section>

          <section id="dados">
            <h2>2. Quais dados utilizamos</h2>
            <p>Podemos utilizar dados informados por você ou vinculados ao seu cadastro comercial, como:</p>
            <ul>
              <li>nome, razão social, CPF ou CNPJ;</li>
              <li>e-mail, telefone e endereço;</li>
              <li>informações necessárias à análise e manutenção do cadastro comercial;</li>
              <li>pedidos, produtos favoritos, carrinho e histórico de atendimento;</li>
              <li>registros básicos de acesso e uso, necessários à segurança e ao funcionamento do site.</li>
            </ul>
          </section>

          <section id="finalidades">
            <h2>3. Para que usamos esses dados</h2>
            <p>Utilizamos os dados para:</p>
            <ul>
              <li>criar, confirmar e proteger sua conta;</li>
              <li>identificar condições comerciais, disponibilidade de produtos e ofertas aplicáveis;</li>
              <li>receber, acompanhar, faturar e entregar pedidos;</li>
              <li>enviar avisos importantes sobre sua conta, compras e etapas do pedido;</li>
              <li>prestar atendimento e, quando apropriado, ajudar na continuidade de uma compra iniciada;</li>
              <li>cumprir obrigações legais, prevenir fraudes e proteger clientes e a empresa.</li>
            </ul>
          </section>

          <section id="compartilhamento">
            <h2>4. Com quem os dados podem ser compartilhados</h2>
            <p>Compartilhamos apenas o necessário com prestadores que apoiam a operação, como serviços de hospedagem, autenticação, comunicação, atendimento, entrega e suporte. Também podemos fornecer informações quando houver obrigação legal ou solicitação válida de autoridade competente.</p>
            <p>Alguns desses serviços podem processar dados fora do Brasil. Nesses casos, adotamos cuidados compatíveis com a proteção prevista nesta política e na legislação aplicável.</p>
            <p><strong>Não vendemos nem alugamos seus dados pessoais.</strong></p>
          </section>

          <section id="protecao">
            <h2>5. Como protegemos seus dados</h2>
            <p>Adotamos medidas de segurança e controle de acesso adequadas à natureza das informações tratadas. O acesso aos dados é limitado às pessoas e aos serviços que precisam deles para desempenhar suas funções.</p>
            <p>Você também pode ajudar mantendo sua senha em sigilo e evitando compartilhá-la com terceiros.</p>
          </section>

          <section id="retencao">
            <h2>6. Por quanto tempo mantemos os dados</h2>
            <p>Os dados são mantidos pelo período necessário para prestar os serviços, cumprir obrigações legais, preservar o histórico comercial e proteger direitos. Quando não houver mais uma finalidade legítima para mantê-los, eles poderão ser excluídos ou anonimizados.</p>
          </section>

          <section id="cookies">
            <h2>7. Cookies e armazenamento no navegador</h2>
            <p>Utilizamos recursos necessários para manter sua sessão, lembrar preferências básicas e garantir o funcionamento seguro do e-commerce. O carrinho associado à sua conta é mantido para que você possa continuar sua compra em outro dispositivo.</p>
            <p>Se você permitir, usamos cookies de análise para entender quais páginas e produtos despertam interesse e como a loja é utilizada. Podemos compartilhar esses dados de navegação com o Google Analytics, sem enviar nome, documento, e-mail ou telefone. Você pode recusar essa análise ou mudar sua escolha em “Preferências de cookies”, no rodapé. Não utilizamos cookies de publicidade.</p>
          </section>

          <section id="direitos">
            <h2>8. Seus direitos</h2>
            <p>Nos termos da legislação aplicável, você pode solicitar:</p>
            <ul>
              <li>confirmação e acesso aos seus dados;</li>
              <li>correção de informações incompletas ou desatualizadas;</li>
              <li>informações sobre o uso e o compartilhamento dos dados;</li>
              <li>exclusão, anonimização ou bloqueio, quando cabível;</li>
              <li>revisão de consentimentos e outras providências previstas em lei.</li>
            </ul>
            <p>Algumas informações podem precisar ser mantidas para cumprir obrigações legais ou preservar direitos.</p>
          </section>

          <section id="contato" className="privacy-contact">
            <span><MessageCircle /></span>
            <div>
              <h2>9. Fale conosco</h2>
              <p>Para dúvidas ou solicitações relacionadas aos seus dados pessoais, fale com a equipe da Ômega Distribuidora pelo WhatsApp.</p>
              <a href={privacyWhatsappUrl} target="_blank" rel="noopener noreferrer">Entrar em contato</a>
            </div>
          </section>

          <section id="atualizacoes">
            <h2>10. Atualizações desta política</h2>
            <p>Esta política poderá ser atualizada para acompanhar melhorias no serviço ou alterações legais. A versão vigente e sua data de atualização estarão sempre disponíveis nesta página.</p>
          </section>
        </article>
      </div>
    </main>
    <PublicSiteFooter />
  </div>
}
