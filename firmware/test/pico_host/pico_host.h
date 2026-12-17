/* Just enough of the pico-sdk to compile main.c on the host: pins go nowhere, flash is an array, the clock is a
 * variable the test moves, and what main.c sends over USB lands in a buffer. */
#ifndef PICO_HOST_H
#define PICO_HOST_H
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#define PICO_DEFAULT_LED_PIN 25
#define PICO_FLASH_SIZE_BYTES (256 * 1024)
#define FLASH_SECTOR_SIZE 4096u
#define FLASH_PAGE_SIZE 256u
#define GPIO_OUT 1
#define GPIO_IN 0
#define GPIO_FUNC_SPI 1
#define SPI_CPOL_0 0
#define SPI_CPHA_0 0
#define SPI_MSB_FIRST 0
#define spi0 NULL
#define __no_inline_not_in_flash_func(f) f

static uint8_t host_flash[PICO_FLASH_SIZE_BYTES];
#define XIP_BASE ((uintptr_t)host_flash)
static uint32_t host_ms = 1000;
static bool host_pin[32];
static char host_usb[64 * 1024];
static size_t host_usb_len;

typedef uint32_t absolute_time_t;
struct repeating_timer { int unused; };
typedef bool (*repeating_timer_callback_t)(struct repeating_timer *);
typedef int stdio_driver_t;
static stdio_driver_t stdio_usb;

static inline absolute_time_t get_absolute_time(void) { return host_ms; }
static inline uint32_t to_ms_since_boot(absolute_time_t t) { return t; }
static inline void sleep_ms(uint32_t ms) { host_ms += ms; }
static inline void sleep_us(uint64_t us) { (void)us; }
static inline void tight_loop_contents(void) {}
static inline bool add_repeating_timer_ms(int32_t ms, repeating_timer_callback_t cb, void *u, struct repeating_timer *t) { (void)ms; (void)cb; (void)u; (void)t; return true; }

static inline void gpio_init(unsigned p) { (void)p; }
static inline void gpio_set_dir(unsigned p, int d) { (void)p; (void)d; }
static inline void gpio_set_function(unsigned p, int f) { (void)p; (void)f; }
static inline void gpio_pull_down(unsigned p) { (void)p; }
static inline void gpio_put(unsigned p, bool v) { host_pin[p & 31] = v; }
static inline bool gpio_get(unsigned p) { return host_pin[p & 31]; }

static inline unsigned spi_init(void *s, unsigned hz) { (void)s; return hz; }
static inline void spi_set_format(void *s, unsigned b, int cpol, int cpha, int order) { (void)s; (void)b; (void)cpol; (void)cpha; (void)order; }
static inline int spi_write_blocking(void *s, const uint8_t *b, size_t n) { (void)s; (void)b; return (int)n; }

static inline uint32_t save_and_disable_interrupts(void) { return 0; }
static inline void restore_interrupts(uint32_t s) { (void)s; }
static inline void flash_range_erase(uint32_t off, size_t n) { memset(host_flash + off, 0xff, n); }
static inline void flash_range_program(uint32_t off, const uint8_t *d, size_t n) { memcpy(host_flash + off, d, n); }

static inline bool stdio_init_all(void) { return true; }
static inline void stdio_set_translate_crlf(stdio_driver_t *d, bool t) { (void)d; (void)t; }
static inline bool stdio_usb_connected(void) { return true; }
static inline void stdio_flush(void) {}
static inline int getchar_timeout_us(uint32_t us) { (void)us; return -1; }
static inline int stdio_put_string(const char *s, int len, bool newline, bool cr)
{
    (void)newline; (void)cr;
    if (host_usb_len + (size_t)len + 1 > sizeof host_usb) return 0;
    memcpy(host_usb + host_usb_len, s, (size_t)len);
    host_usb_len += (size_t)len;
    host_usb[host_usb_len] = 0;
    return len;
}
static inline bool watchdog_caused_reboot(void) { return true; }
static inline void watchdog_reboot(uint32_t pc, uint32_t sp, uint32_t ms) { (void)pc; (void)sp; (void)ms; }
#endif
