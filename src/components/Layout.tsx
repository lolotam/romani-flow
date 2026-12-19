import { ReactNode } from "react";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { AppSidebar } from "./AppSidebar";
import { Menu } from "lucide-react";
import { LanguageToggle } from "@/components/ui/LanguageToggle";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useLanguage } from "@/contexts/LanguageContext";
import { useIsMobile } from "@/hooks/use-mobile";

interface LayoutProps {
  children: ReactNode;
}

export function Layout({ children }: LayoutProps) {
  const { t, language } = useLanguage();
  const mobile = useIsMobile();

  return (
    <SidebarProvider defaultOpen={true}>
      <div className="min-h-screen flex w-full bg-background" dir={language === 'ar' ? 'rtl' : 'ltr'}>
        <AppSidebar />
        <div className="flex-1 flex flex-col min-w-0">
          <header className="min-h-14 flex items-center justify-between gap-2 border-b border-border bg-card px-2 sm:px-4 py-2">
            <h1 className="flex items-center justify-center gap-2 whitespace-nowrap text-lg font-semibold text-foreground flex-1 lg:justify-start lg:flex-none">
              <img src="/rw.svg" alt="" width="30" height="30" className="md:hidden" />
              {t('header.title')}
            </h1>
            <div className="flex items-center gap-2">
              <ThemeToggle collapsed={mobile} />
              <LanguageToggle />
              <SidebarTrigger className="md:ml-2">
                <Menu className="h-5 w-5" />
              </SidebarTrigger>
            </div>
          </header>
          <main className="flex-1 overflow-auto">
            {children}
          </main>
        </div>
      </div>
    </SidebarProvider>
  );
}
